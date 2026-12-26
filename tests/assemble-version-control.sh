#!/bin/sh
# Control for the content-derived asset version in scripts/assemble-static.sh.
# Usage: sh tests/assemble-version-control.sh   (no real WASM build needed)
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
T=$(mktemp -d "${TMPDIR:-/tmp}/cvd-assemble-version.XXXXXX")
trap 'rm -rf "$T"' EXIT
trap 'exit 1' HUP INT TERM
fail() { echo "FAIL $1" >&2; exit 1; }
wasm() { printf '\000asm\001\000\000\000%s' "$2" > "$T/$1"; }
fresh() { rm -rf "$T/src"; cp -R "$ROOT/static" "$T/src"; }
build() { ( cd "$T" && sh "$ROOT/scripts/assemble-static.sh" src "$1" "$2" "$3" ) > "$T/$3.log" 2>&1; }
# Print the single token used across the whole output tree.
token() {
  t=$(grep -rhoE '[?]v=local-wasm-[0-9]+' "$T/$1" | sort -u)
  printf '%s\n' "$t" | grep -qxE '[?]v=local-wasm-[0-9]{64}' && [ "$(printf '%s\n' "$t" | wc -l)" -eq 1 ] || return 1
  printf '%s' "$t"
}
differs() { build "$2" "$3" "$1" || fail "$1 build"; n=$(token "$1") || fail "$1 token"; [ "$n" != "$base" ] || fail "$1 kept the token"; echo "ok $1"; }
rejects() { if build h1 c1 "$1"; then fail "$1 accepted"; fi; grep -qE "$2" "$T/$1.log" || fail "$1 wrong reason"; echo "ok $1"; }

wasm h1 host-1; wasm h2 host-2; wasm c1 coord-1; wasm c2 coord-2
fresh
build h1 c1 first || { cat "$T/first.log" >&2; fail first; }
base=$(token first) || fail 'first token'
diff -r "$ROOT/static" "$T/src" > /dev/null || fail 'source mutated'
fresh; find "$T/src" -exec touch -t 200001010000 {} +
build h1 c1 second || fail second
diff -r "$T/first" "$T/second" || fail 'rebuild not identical'
echo 'ok stable'
differs host-wasm h2 c1
differs coordinator-wasm h1 c2
printf '\n// control\n' >> "$T/src/js/app.js"; differs js h1 c1
fresh; printf '\n// control\n' >> "$T/src/wasm-host/plugin-worker.js"; differs worker h1 c1
fresh; f=$(find "$T/src" -name 'lightweight-charts.standalone.production.mjs'); [ -n "$f" ] || fail 'third-party file'
printf '\n// control\n' >> "$f"; differs third-party h1 c1
fresh; printf '\nimport "./x.js?v=local-wasm-26"\n' >> "$T/src/js/app.js"; rejects mixed 'must all be'
fresh; sed 's/[?]v=local-wasm-27//g' "$ROOT/static/index.html" > "$T/src/index.html"; rejects missing-index 'index.html has no'
echo "PASS $base"
