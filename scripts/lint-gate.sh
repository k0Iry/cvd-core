#!/usr/bin/env bash
# Lint gate: formatting and clippy with warnings denied. One command:
#   scripts/lint-gate.sh <OUT_DIR>
# The toolchain (and so the lint set) is pinned by rust-toolchain.toml.
#
#   - `cargo fmt --check` for the root workspace (rustfmt.toml).
#   - clippy, all targets, `-D warnings`, for the root workspace and for
#     crates/browser-coordinator (its own workspace). The lints allowed on
#     purpose are listed in the two Cargo.toml files.
#
#   - THIRD_PARTY_LICENSES.txt is what scripts/third-party-licenses.py writes
#     for the two Cargo.lock files: a dependency change that is not followed by
#     a regenerated file fails here.
#   - Every crate the coordinator's Cargo.lock holds is at the version the main
#     Cargo.lock holds (scripts/check-lock-versions.py): the two workspaces
#     share the SDK and serde_json, and must build them from the same source.
#
# crates/browser-coordinator is not format-checked: it is written in a dense
# hand format that rustfmt would rewrite throughout.
#
#   CVD_TARGET_DIR   cargo target directory to reuse (default: OUT_DIR/target)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
. "$ROOT/scripts/out-guard.sh"
OUT=$(out_guard "$ROOT" "${1:?usage: lint-gate.sh <OUT_DIR>}") || exit 1
T=${CVD_TARGET_DIR:-$OUT/target}
unset CARGO_TARGET_DIR RUSTFLAGS
mkdir -p "$OUT"; cd "$ROOT"
echo "== format (root workspace)"
cargo fmt --all -- --check
echo "== clippy (root workspace, all targets, warnings denied)"
cargo clippy --locked --workspace --all-targets --target-dir "$T" -- -D warnings
echo "== clippy (coordinator, all targets, warnings denied)"
( cd crates/browser-coordinator && cargo clippy --locked --all-targets --target-dir "$T/coordinator" -- -D warnings )
echo "== the two workspaces lock the same versions of what they share"
python3 scripts/check-lock-versions.py
echo "== third-party licence notices match the locked dependency graph"
python3 scripts/third-party-licenses.py --check
echo "LINT GATE PASS"
