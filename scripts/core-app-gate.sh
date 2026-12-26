#!/usr/bin/env bash
# Self-contained CLEAN-CORE application/interaction gate.
#   scripts/core-app-gate.sh <OUT_DIR> [reps]
# Builds, from THIS checkout only (no sibling repos, audit paths, Release
# assets or generated static wasm): the trusted host + coordinator wasm, the
# TEST-ONLY `cvd`/`flow` alias fixtures (tests/fixtures/wasm/interaction-plugin),
# assembles the shipped static tree (whitelist + assets.json) and runs the real
# app/Worker/LWC interaction suite (tests/browser-interaction.mjs) against it.
# The fixtures are imported through the app's file input only; they never enter
# the assembled static tree, Docker context or any Release.
# Exit 0 only when every build step ran, the assembled tree carries exactly the
# two trusted wasm, and every scenario in the inventory completed.
# CORE_APP_GATE_INJECT=<build|assemble|interaction|inventory|coverage|lwcrender> forces that step
# to fail (control: omitted required work can never return zero).
set -euo pipefail
# One validator for BOTH pinned inventories (default 19 and ctxdemo coverage 2):
#   check_inventory <label> <interaction-results.json> <comma-sorted-want>
# Nonzero unless the scenario set equals want exactly, every scenario all_ok,
# errors empty and cleanup.ok === true. Inputs pass as argv (no interpolation).
check_inventory() {
  node -e '
const [label, file, wantCsv] = process.argv.slice(1)
const r = JSON.parse(require("fs").readFileSync(file, "utf8"))
const want = wantCsv.split(",").filter(Boolean); const got = Object.keys(r.scenarios || {}).sort()
if (!want.length || want.join() !== got.join()) { console.error("FAIL " + label + " inventory want", want, "got", got); process.exit(1) }
const bad = got.filter(k => r.scenarios[k].all_ok !== true)
if (bad.length || !Array.isArray(r.errors) || r.errors.length || !r.cleanup || r.cleanup.ok !== true) { console.error("FAIL " + label, bad, r.errors, r.cleanup); process.exit(1) }
console.log(label.toUpperCase(), "INVENTORY", got.length, "scenarios:", got.join(","))' "$@"
}
# Validator-only entry (tests/gate-validators.test.mjs): no build/browser/OUT.
if [ "${1:-}" = --check-inventory ]; then shift; check_inventory "$@"; exit; fi
ROOT=$(cd "$(dirname "$0")/.." && pwd); REPS=${2:-1}
. "$ROOT/scripts/out-guard.sh"
# Validate canonical OUT against the source tree BEFORE any mkdir/rm below.
OUT=$(out_guard "$ROOT" "${1:?OUT_DIR}"); mkdir -p "$OUT"; cd "$ROOT"
# Refuse ambient artifact overrides: every input identity is explicit below.
for v in $(env | sed -n 's/^\(CVD_[A-Z_]*\)=.*/\1/p'); do
  case $v in CVD_CHROMIUM|CVD_HARD_TIMEOUT_MIN) ;; *) unset "$v";; esac
done
unset CARGO_TARGET_DIR
inject() { if [ "${CORE_APP_GATE_INJECT:-}" = "$1" ]; then echo "injected failure: $1" >&2; exit 1; fi; }
T=$OUT/target; FX=$OUT/fixtures; ST=$OUT/static; RES=$OUT/interaction; COV=$OUT/coverage
rm -rf "$FX" "$ST" "$RES" "$COV"; mkdir -p "$FX"
echo "== build trusted host + coordinator wasm from source"
inject build
echo "== acquire locked deps of root + standalone workspaces (network; honours CARGO_NET_OFFLINE)"
for d in . crates/browser-coordinator tests/fixtures/wasm/interaction-plugin; do ( cd "$d" && cargo fetch --locked ); done
cargo build --offline --locked --target-dir "$T/host" --profile wasm-release --target wasm32-unknown-unknown -p cvd-browser-host
( cd crates/browser-coordinator && cargo build --offline --locked --release --target wasm32-unknown-unknown --target-dir "$T/coordinator" )
HOST=$T/host/wasm32-unknown-unknown/wasm-release/cvd_browser_host.wasm
COORD=$T/coordinator/wasm32-unknown-unknown/release/cvd_browser_coordinator.wasm
echo "== build TEST-ONLY cvd/flow alias fixtures + ctxdemo warm-up coverage fixture"
for f in cvd flow ctxdemo; do
  ( cd tests/fixtures/wasm/interaction-plugin && cargo build --offline --locked --release --target wasm32-unknown-unknown --features "$f" --target-dir "$T/fixture-$f" )
  cp "$T/fixture-$f/wasm32-unknown-unknown/release/interaction_fixture.wasm" "$FX/cvd_indicator_$f.wasm"
done
echo "== assemble shipped static tree"
inject assemble
sh scripts/assemble-static.sh static "$HOST" "$COORD" "$ST"
got=$(cd "$ST" && find . -name '*.wasm' | sort | tr '\n' ' ')
[ "$got" = "./wasm-host/cvd_browser_coordinator.wasm ./wasm-host/cvd_browser_host.wasm " ] || { echo "FAIL assembled wasm set: $got"; exit 1; }
test -s "$ST/wasm-host/assets.json"
sha256sum "$HOST" "$COORD" "$FX"/*.wasm "$ST/js/app.js" | tee "$OUT/artifact-hashes.txt"
echo "== real Chromium app interaction (clean-core fixtures)"
inject interaction
CVD_STATIC_ROOT=$ST CVD_LOCAL_WASM=$FX/cvd_indicator_cvd.wasm,$FX/cvd_indicator_flow.wasm \
  CVD_INTERACTION_OUT=$RES CVD_REPS=$REPS timeout 3000 node tests/browser-interaction.mjs
echo "== scenario inventory"
inject inventory
# Pinned scenario inventory (19); a skipped or renamed scenario fails.
want=cached_drag,cached_zoom,crossing_buffer,crossing_newer,hidden_resize_resume,history_prepend_delayed,hover_reload_latest,indicator_menu,lifecycle_away_inflight_return,lifecycle_hidden_async_init,long_drag,pane_contract,pane_label_resize,realtime_while_history,source_reset_new_grid,source_status,startup_wasm_delayed,startup_wasm_failed,wide_zoom_return
check_inventory scenario "$RES/interaction-results.json" "$want"
echo "== warm-up coverage (cvd+flow+ctxdemo; 30m drag + same-fix TF roundtrip)"
inject coverage
# Separate run so the 19-scenario inventory keeps its 2-plugin expectations.
# Pinned coverage inventory (2); omission/rename/failure is nonzero.
covwant=tf_roundtrip_pending,warmup_exposed_drag
CVD_STATIC_ROOT=$ST CVD_LOCAL_WASM=$FX/cvd_indicator_cvd.wasm,$FX/cvd_indicator_flow.wasm,$FX/cvd_indicator_ctxdemo.wasm \
  CVD_SCENARIOS=$covwant CVD_INTERACTION_OUT=$COV CVD_REPS=$REPS timeout 1200 node tests/browser-interaction.mjs
check_inventory coverage "$COV/interaction-results.json" "$covwant"
echo "== real-LWC plugin renderer regression (assembled static tree)"
inject lwcrender
# Exactly 4 renderer kinds must PASS; nonzero exit propagates via set -e.
CVD_STATIC_ROOT=$ST timeout 120 node tests/lwc-tail-update-browser.mjs | tee "$OUT/lwc-render-browser.log"
[ "$(grep -c '^PASS ' "$OUT/lwc-render-browser.log")" = 4 ] && grep -qx '4/4 renderer kinds GREEN' "$OUT/lwc-render-browser.log" || { echo "FAIL lwcrender inventory"; exit 1; }
# Direct-LWC historical update (#2194): exactly 12 cases (6 x Line/Histogram) on the shipped vendor.
CVD_STATIC_ROOT=$ST timeout 120 node tests/lwc-historical-update-browser.mjs | tee "$OUT/lwc-historical-update.log"
[ "$(grep -c '^PASS ' "$OUT/lwc-historical-update.log")" = 12 ] && grep -qx '12/12 historical-update cases GREEN' "$OUT/lwc-historical-update.log" || { echo "FAIL lwc historical-update inventory"; exit 1; }
# Public segmented_lines custom history + native tail: real CDP frames/pointer, exactly 11 checks.
CVD_STATIC_ROOT=$ST timeout 120 node tests/lwc-segmented-hover-browser.mjs | tee "$OUT/lwc-segmented-hover.log"
[ "$(grep -c '^PASS ' "$OUT/lwc-segmented-hover.log")" = 11 ] && grep -qx '11/11 segmented draw+hover checks GREEN' "$OUT/lwc-segmented-hover.log" || { echo "FAIL lwc segmented-hover inventory"; exit 1; }
echo "CORE APP GATE PASS"
