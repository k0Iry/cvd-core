// applyLevels must be indistinguishable from the original whole-depth
// Map + sort rebuild, kept here verbatim-in-behavior as an independent oracle.
// Timing comparison (report only): CVD_BOOK_MERGE_BENCH=1 node --test tests/book-merge.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import { applyLevels } from "../static/js/book-panel.js"

function reference(prev, changes, desc) {
  if (!Array.isArray(changes)) return null
  const levels = new Map()
  for (const row of prev) levels.set(row[0], row)
  for (const row of changes) {
    if (!Array.isArray(row) || !Number.isFinite(row[0]) || !Number.isFinite(row[1])) return null
    if (row[1] === 0) levels.delete(row[0])
    else levels.set(row[0], [row[0], row[1]])
  }
  return Array.from(levels.values()).sort((a, b) => desc ? b[0] - a[0] : a[0] - b[0])
}

const outcome = (f, ...args) => { try { return { value: f(...args) } } catch (e) { return { threw: e.constructor.name } } }
function freeze(v) { if (Array.isArray(v)) { v.forEach(freeze); Object.freeze(v) } return v }
// Same value (incl. -0), same serialized bytes, same reuse of untouched rows,
// fresh outer array; frozen inputs make any mutation throw.
function same(prev, changes, desc, label) {
  freeze(prev); freeze(changes)
  const want = outcome(reference, prev, changes, desc), got = outcome(applyLevels, prev, changes, desc)
  assert.deepStrictEqual(got, want, label)
  if (!Array.isArray(want.value)) return got.value
  assert.equal(JSON.stringify(got.value), JSON.stringify(want.value), label)
  assert.notEqual(got.value, prev, label)
  const old = new Set(prev), patch = new Set(changes)
  got.value.forEach((row, i) => {
    assert.equal(old.has(row), old.has(want.value[i]), `${label}: row reuse at ${i}`)
    if (old.has(row)) assert.equal(row, want.value[i], label)
    assert.ok(!patch.has(row), `${label}: change row aliased at ${i}`)
  })
  return got.value
}

// mulberry32
function rng(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pick = (r, n) => Math.floor(r() * n)
function shuffle(r, a) { for (let i = a.length - 1; i > 0; i--) { const j = pick(r, i + 1); [a[i], a[j]] = [a[j], a[i]] } return a }
const order = desc => (a, b) => desc ? b[0] - a[0] : a[0] - b[0]

for (const desc of [true, false]) {
  const name = desc ? "bids" : "asks"
  const sorted = rows => rows.slice().sort(order(desc))

  test(`${name}: edge cases match the reference`, () => {
    const prev = () => sorted([[10, 1], [11, 2], [12, 3], [13, 4]])
    const cases = {
      "empty both": [[], []],
      "empty prev": [[], [[2, 1], [1, 1], [3, 1]]],
      "empty changes": [prev(), []],
      "same quantity": [prev(), [[11, 2]]],
      "delete absent": [prev(), [[9, 0], [11.5, 0], [14, 0]]],
      "delete all": [prev(), [[12, 0], [10, 0], [13, 0], [11, 0]]],
      "negative zero quantity deletes": [prev(), [[11, -0]]],
      "both ends and middle": [prev(), [[9, 5], [14, 6], [11.5, 7]]],
      "ascending changes": [prev(), [[9, 1], [10, 0], [12, 9], [15, 1]]],
      "descending changes": [prev(), [[15, 1], [12, 9], [10, 0], [9, 1]]],
      "duplicate: last write": [prev(), [[11, 5], [11, 6], [11, 7]]],
      "duplicate: write then delete": [prev(), [[11, 5], [12, 1], [11, 0]]],
      "duplicate: delete then write": [prev(), [[11, 0], [9, 1], [11, 8]]],
      "duplicate: new then deleted": [prev(), [[11.5, 1], [11.5, 0]]],
      "signed zero price": [sorted([[0, 1], [1, 1]]), [[-0, 2]]],
      "signed zero duplicates": [sorted([[-1, 1], [1, 1]]), [[0, 2], [-0, 3]]],
      "negative prices and quantities": [sorted([[-2, 1], [-1, 1]]), [[-1.5, -3]]],
      "extra fields": [sorted([[1, 2, "keep"], [2, 3, "keep"]]), [[2, 4, "drop"]]],
      "zero quantity already in prev": [sorted([[1, 0], [2, 1]]), [[3, 1]]],
      "reversed prev": [prev().reverse(), [[11, 9]]],
      "reversed prev, no changes": [prev().reverse(), []],
      "shuffled prev": [[[12, 1], [10, 1], [13, 1], [11, 1]], [[11, 0], [14, 1]]],
      "duplicate prev": [sorted([[10, 1], [10, 2], [11, 1]]), []],
      "duplicate prev, touched": [sorted([[10, 1], [10, 2], [11, 1]]), [[10, 3]]],
      "late disorder in prev": [[...prev(), [11.5, 1]], [[11, 0]]],
      "string price in prev": [[["10", 1], ["11", 2]], [[10, 5]]],
      "infinite price in prev": [sorted([[Infinity, 1], [1, 1]]), [[2, 1]]],
      "NaN price in prev": [[[NaN, 1]], []],
      "array-like row in prev": [[{ 0: 10, 1: 1 }], [[10, 2]]],
      "empty row in prev": [[[]], []],
      "null row in prev": [[null], [[1, 1]]],
      "null row in prev, bad change": [[null], [[NaN, 1]]],
      "null prev": [null, []],
      "null prev, bad change": [null, [null]],
      "undefined prev, no changes array": [undefined, undefined],
      "iterable prev": [new Set([[1, 1], [2, 1]]), [[2, 0], [3, 1]]],
    }
    for (const [label, [p, c]] of Object.entries(cases)) same(p, c, desc, label)
  })

  test(`${name}: malformed changes reject the whole delta`, () => {
    const prev = sorted([[1, 1], [2, 2]])
    for (const c of [undefined, null, {}, "x", 1]) assert.equal(same(prev, c, desc, String(c)), null)
    for (const bad of [null, undefined, 1, "ab", {}, [], [1], [NaN, 1], [1, NaN], [Infinity, 1], [1, -Infinity], ["1", 1], [1, "1"], [null, 0]]) {
      assert.equal(same(prev, [bad], desc, "only"), null)
      assert.equal(same(prev, [[3, 1], bad], desc, "last"), null)
      assert.equal(same(prev, [bad, [3, 1]], desc, "first"), null)
    }
    assert.equal(same(prev, new Array(2), desc, "holes"), null)
  })

  test(`${name}: randomized differential`, () => {
    const r = rng(desc ? 0xB1D5 : 0xA5C5)
    const qty = () => r() < 0.3 ? 0 : pick(r, 1e6) / 1000
    for (let round = 0; round < 4000; round++) {
      const span = 1 + pick(r, 80)
      const price = () => (1000 + pick(r, span)) / 10
      const prices = new Set(Array.from({ length: pick(r, span + 1) }, price))
      const prev = sorted([...prices].map(p => [p, 1 + pick(r, 100)]))
      if (r() < 0.1) shuffle(r, prev)
      if (r() < 0.1 && prev.length) prev.splice(pick(r, prev.length + 1), 0, [prev[pick(r, prev.length)][0], 777])
      const changes = Array.from({ length: pick(r, 30) }, () => [price(), qty()])
      if (r() < 0.4) changes.sort(order(r() < 0.5))
      if (r() < 0.05) changes.splice(pick(r, changes.length + 1), 0, [price(), NaN])
      same(prev, changes, desc, `round ${round}`)
    }
  })

  test(`${name}: randomized chains stay identical over many deltas`, () => {
    const r = rng(desc ? 7 : 8)
    let got = sorted(Array.from({ length: 500 }, (_, i) => [(50000 + i) / 100, 1 + i])), want = got
    for (let i = 0; i < 1500; i++) {
      const changes = freeze(Array.from({ length: pick(r, 25) }, () => [(49900 + pick(r, 700)) / 100, r() < 0.45 ? 0 : 1 + pick(r, 9999)]))
      got = freeze(applyLevels(got, changes, desc)); want = reference(want, changes, desc)
      assert.deepStrictEqual(got, want, `step ${i}`)
    }
    assert.ok(got.length)
  })
}

// Registered only on request, so the default suite reports zero skipped.
if (process.env.CVD_BOOK_MERGE_BENCH === "1") test("timing: linear merge vs whole-depth Map+sort", t => {
  const STEPS = 200, ROUNDS = 15
  const median = a => a.sort((x, y) => x - y)[a.length >> 1]
  for (const depth of [2000, 5000]) for (const patch of [0, 10, 50, 200]) {
    // One fixed chain per side, updates concentrated near the touch; wire
    // order is updates/inserts first, then deletes (so usually unsorted).
    const r = rng(depth + patch)
    const work = [true, false].map(desc => {
      const at = i => Math.round((desc ? 5e6 - i : 5e6 + 1 + i) * 1) / 100
      const base = Array.from({ length: depth }, (_, i) => [at(i * 2), 1 + pick(r, 1e6) / 1000])
      const deltas = Array.from({ length: STEPS }, () => Array.from({ length: patch }, () => [at(Math.floor(r() ** 3 * depth * 2)), r() < 0.35 ? 0 : 1 + pick(r, 1e6) / 1000])
        .sort((a, b) => (a[1] === 0) - (b[1] === 0) || order(desc)(a, b)))
      return { desc, base, deltas }
    })
    const run = f => work.map(w => w.deltas.reduce((p, c) => f(p, c, w.desc), w.base))
    assert.deepStrictEqual(run(applyLevels), run(reference))
    const ms = { old: [], now: [] }
    for (let i = 0; i < ROUNDS; i++) for (const k of i % 2 ? ["old", "now"] : ["now", "old"]) {
      const t0 = performance.now(); run(k === "old" ? reference : applyLevels); ms[k].push((performance.now() - t0) / STEPS)
    }
    const old = median(ms.old), now = median(ms.now)
    t.diagnostic(`depth ${depth}/side, patch ${patch}/side: old ${(old * 1000).toFixed(1)} us, new ${(now * 1000).toFixed(1)} us per two-sided delta (${(old / now).toFixed(1)}x)`)
  }
})
