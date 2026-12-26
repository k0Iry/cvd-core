import test from 'node:test'
import assert from 'node:assert/strict'
import { exportLayout, frameInk, depthBars, neutralInk } from './screenshot-export-lib.mjs'

const image = (width, height, bg) => { const data = Buffer.alloc(width * height * 4); for (let i = 0; i < data.length; i += 4) data.set([...bg, 255], i); return { width, height, data } }
const fill = (img, x, y, w, h, c) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) img.data.set([...c, 255], (j * img.width + i) * 4) }
const chart = { x: 0, y: 0, w: 200, h: 100 }, side = { x: 208, y: 0, w: 80, h: 100 }, stack = { x: 0, y: 108, w: 200, h: 100 }

test('layout: header, padding and exact chart, side and stacked exports only', () => {
  const at = (w, h, book, dpr = 1) => exportLayout({ width: w, height: h }, { dpr, chart, book })
  const L = (...a) => at(...a)?.kind ?? null
  assert.equal(L(216, 138, null), 'chart')
  assert.equal(L(216, 156, null), 'chart', 'wrapped header')
  assert.equal(L(200, 100, null), null, 'bare chart')
  assert.equal(L(216, 108, null), null, 'header missing')
  assert.equal(L(216, 147, null), null, 'not a whole header line')
  assert.equal(L(200, 138, null), null, 'side padding missing')
  assert.equal(L(216, 130, null), null, 'bottom padding missing')
  assert.equal(L(224, 138, null), null, 'gutter without a book')
  assert.equal(L(216, 138, side), null, 'book missing from the export')
  assert.equal(L(216, 138, stack), null, 'stacked book missing from the export')
  assert.equal(L(296, 138, side), null, 'gutter missing beside the book')
  assert.equal(L(216, 238, stack), null, 'gutter missing above the book')
  assert.equal(L(304, 138, side), 'side')
  assert.equal(L(608, 276, side, 2), 'side')
  assert.equal(L(304, 138, side, 2), null, 'CSS-px export on HiDPI')
  assert.equal(L(216, 246, stack), 'stack')
  assert.deepEqual(at(608, 312, side, 2).book, { x: 432, y: 96, w: 160, h: 200 })
})
for (const [theme, bg, green, red, text] of [['dark', [15, 17, 21], [24, 72, 47], [92, 41, 45], [139, 148, 167]], ['light', [250, 250, 250], [176, 223, 196], [245, 193, 193], [90, 98, 112]]]) {
  test(`${theme}: depth bars and neutral ink`, () => {
    const img = image(100, 60, bg), all = { x: 0, y: 0, w: 100, h: 60 }
    assert.deepEqual([depthBars(img, all).ask.px, neutralInk(img, all).ink], [0, 0])
    fill(img, 60, 5, 30, 4, red); fill(img, 60, 10, 10, 4, red); fill(img, 10, 40, 20, 4, green)
    assert.equal(neutralInk(img, all).ink, 0, 'bars are not text')
    const d = depthBars(img, all)
    assert.deepEqual([d.ask.px, d.bid.px, d.ask.widths, d.ask.midY < d.bid.midY], [160, 80, 2, true])
    fill(img, 5, 25, 12, 2, text)
    assert.deepEqual([neutralInk(img, all).ink, neutralInk(img, all).cols], [24, 12])
    const out = image(216, 156, bg), F = exportLayout(out, { dpr: 1, chart, book: null })
    fill(out, 8, 12, 20, 2, text)
    assert.deepEqual(frameInk(out, F, 1), { lines: [40, 0], padding: [0, 0, 0] }, 'blank second header line')
    fill(out, 0, 60, 8, 1, text); fill(out, 210, 60, 2, 1, green)
    assert.deepEqual(frameInk(out, F, 1).padding.map(n => n > 0), [true, true, false], 'content in the padding')
  })
}
