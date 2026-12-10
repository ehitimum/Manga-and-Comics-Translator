import test from 'node:test';
import assert from 'node:assert/strict';
import * as g from '../extension/engine/geometry.js';

test('coverage and exclusion zones', () => {
  const a = { x: 0, y: 0, w: 10, h: 10 };
  assert.equal(g.coverage(a, { x: 5, y: 0, w: 10, h: 10 }), 0.5);
  assert.equal(g.isExcluded(a, [{ x: 5, y: 0, w: 10, h: 10 }]), true);
  assert.equal(g.isExcluded(a, [{ x: 8, y: 8, w: 10, h: 10 }]), false);
  assert.equal(g.isExcluded(a, []), false);
});

test('background regions that contain a bubble are dropped', () => {
  const sky = { x: 0, y: 0, w: 100, h: 100 }, bubble = { x: 10, y: 10, w: 20, h: 30 }, other = { x: 200, y: 0, w: 20, h: 20 };
  assert.deepEqual(g.dropContainers([sky, bubble, other]), [bubble, other]);
});

// A candidate as detectBubbles makes it (scale 1, one tile): `row(r)` gives the interior's [x0, x1] on row r.
const shaped = (x, y, w, h, row) => {
  const spans = new Int32Array(h * 2).fill(-1);
  for (let r = 0; r < h; r++) { const s = row(r); if (s) { spans[r * 2] = s[0]; spans[r * 2 + 1] = s[1]; } }
  return { x, y, w, h, spans, sh: h, top: y, left: x, sw: w, scale: 1 };
};
const ellipse = (x, y, w, h) => shaped(x, y, w, h, r => {
  const t = (r + 0.5) / h * 2 - 1, half = (w / 2) * Math.sqrt(1 - t * t);
  return [Math.round(x + w / 2 - half), Math.round(x + w / 2 + half) - 1];
});

test('a shape is read row by row', () => {
  const e = ellipse(100, 50, 80, 120);
  assert.deepEqual(g.spanAt(e, 110), [100, 180]);
  assert.equal(g.spanAt(e, 20), null);
  assert.deepEqual(g.spanAt({ x: 0, y: 0, w: 10, h: 10 }, 5), [0, 10]);
  const patch = shaped(100, 50, 15, 15, () => [100, 114]); // in the ellipse's box, outside its outline
  assert.ok(g.shapeCover(e, patch) < 0.2);
  assert.equal(g.shapeCover(shaped(0, 0, 300, 300, () => [0, 299]), e), 1);
  assert.ok(g.roughness(e) < 2);
  assert.ok(g.roughness(shaped(0, 0, 40, 40, r => (r % 4 < 2 ? [0, 39] : [10, 25]))) > 2);
});

test('a patch in the corner of a bubble\'s box does not drop the bubble', () => {
  const bubble = ellipse(100, 50, 80, 120), patch = shaped(100, 50, 15, 15, () => [100, 114]);
  assert.deepEqual(g.dropContainers([bubble, patch]), [bubble, patch]);
});

test('a ragged gap between the glyphs inside a bubble is dropped, not the bubble', () => {
  const bubble = ellipse(100, 50, 120, 200);
  const gap = shaped(140, 120, 30, 40, r => (r % 6 < 3 ? [140, 169] : [148, 160]));
  assert.deepEqual(g.dropContainers([bubble, gap]), [bubble]);
});

test('a background that surrounds a bubble is dropped', () => {
  const bubble = ellipse(100, 50, 80, 120), floor = shaped(60, 20, 170, 190, () => [60, 229]);
  assert.deepEqual(g.dropContainers([floor, bubble]), [bubble]);
});

test('orientation comes from the ink, defaulting to vertical', () => {
  assert.equal(g.orientationFromInk(180, 34), 'h');
  assert.equal(g.orientationFromInk(156, 216), 'v'); // wide 3-column vertical bubble
  assert.equal(g.orientationFromInk(100, 90), 'v');
});

test('reading order is top row first, right to left', () => {
  const b = (id, x, y) => ({ id, x, y, w: 50, h: 80 });
  const order = g.readingOrder([b('L', 0, 10), b('R', 300, 0), b('M', 150, 20), b('next', 250, 300)]).map(i => i.id);
  assert.deepEqual(order, ['R', 'M', 'L', 'next']);
});

test('glyph scale targets ~18 px columns and is clamped', () => {
  assert.ok(Math.abs(g.glyphScale([34, 36, 35]) - 18 / 35) < 1e-9);
  assert.equal(g.glyphScale([2, 3]), 1); // noise only
  assert.equal(g.glyphScale([200]), 0.35);
  assert.equal(g.glyphScale([5]), 1.6);
  assert.deepEqual(g.inkRuns([0, 3, 3, 0, 0, 2, 1, 4]), [2, 3]);
  assert.deepEqual(g.inkRuns([0, 3, 3, 0, 2, 2], 2), [2, 2]);
});

test('fitFontSize finds the largest fitting size', () => {
  assert.equal(g.fitFontSize(s => s <= 17, 9, 28), 17);
  assert.equal(g.fitFontSize(() => false, 9, 28), 9);
  assert.equal(g.fitFontSize(() => true, 9, 28), 28);
});

test('shape, hashing and LRU', () => {
  assert.equal(g.shapeOf(0.78), 'ellipse');
  assert.equal(g.shapeOf(0.97), 'rect');
  assert.equal(g.hashBytes(new Uint8Array([1, 2, 3])), g.hashBytes(new Uint8Array([1, 2, 3])));
  assert.notEqual(g.hashBytes(new Uint8Array([1, 2, 3])), g.hashBytes(new Uint8Array([1, 2, 4])));
  const lru = new g.LRU(2);
  lru.set('a', 1); lru.set('b', 2); lru.get('a'); lru.set('c', 3);
  assert.equal(lru.get('b'), undefined);
  assert.equal(lru.get('a'), 1);
  assert.equal(lru.size, 2);
});

test('run positions and furigana selection', () => {
  assert.deepEqual(g.runsWithPositions([0, 3, 3, 0, 2, 0]), [{ start: 1, len: 2 }, { start: 4, len: 1 }]);
  // main column 30 px, furigana 14 px right beside it, next main column, its furigana
  const runs = [{ start: 0, len: 30 }, { start: 31, len: 14 }, { start: 60, len: 31 }, { start: 92, len: 14 }];
  assert.deepEqual(g.rubyRuns(runs).map(r => r.start), [31, 92]);
  // DPR 1: thin stray runs beside 15 px columns
  assert.deepEqual(g.rubyRuns([{ start: 0, len: 15 }, { start: 16, len: 2 }, { start: 40, len: 15 }]).map(r => r.start), [16]);
  // two ordinary columns, nothing removed; a far-away thin run is not furigana
  assert.deepEqual(g.rubyRuns([{ start: 0, len: 30 }, { start: 40, len: 28 }]), []);
  assert.deepEqual(g.rubyRuns([{ start: 0, len: 30 }, { start: 80, len: 10 }]), []);
});

test('eroding the light tone seals a 1-pixel gap in an outline', () => {
  // 7x5 light field split by a dark wall at x=3 with a one-pixel gap at y=2
  const w = 7, h = 5, mask = new Uint8Array(w * h).fill(1);
  for (let y = 0; y < h; y++) if (y !== 2) mask[y * w + 3] = 0;
  const out = g.erodeTone(mask, w, h, 1);
  assert.equal(out[2 * w + 3], 0, 'gap closed');
  assert.equal(out[2 * w + 1], 1, 'interior kept');
  assert.equal(mask[2 * w + 3], 1, 'input untouched');
});

// Row spans of a filled shape, as detectInTile keeps them: [x0, x1] per row, -1 where the row is empty.
const shapeSpans = (rows, left) => {
  const spans = new Int32Array(rows.length * 2).fill(-1);
  rows.forEach((r, i) => { if (r) { spans[i * 2] = left + r[0]; spans[i * 2 + 1] = left + r[1]; } });
  return spans;
};
const ellipseRows = (w, h) => Array.from({ length: h }, (_, r) => {
  const y = (r + 0.5 - h / 2) / (h / 2), half = (w / 2) * Math.sqrt(Math.max(0, 1 - y * y));
  return [Math.round(w / 2 - half), Math.max(Math.round(w / 2 - half), Math.round(w / 2 + half) - 1)];
});

test('a bubble outline follows its shape, as fractions of its box', () => {
  const pts = g.outlineFromSpans(shapeSpans(ellipseRows(200, 140), 37), 140, 37, 200);
  assert.ok(pts.length >= 8 && pts.length <= 24, `${pts.length} points`);
  for (const [x, y] of pts) {
    const r = Math.hypot((x - 0.5) / 0.5, (y - 0.5) / 0.5);
    assert.ok(Math.abs(r - 1) < 0.1, `point ${x},${y} is ${r.toFixed(2)} radii out`);
  }
  assert.equal(g.outlineFromSpans(shapeSpans([], 0), 0, 0, 10).length, 0);
  // A box whose bottom row is a little narrower: the corner is not cut off (the last word's full stop sits there).
  const box = g.outlineFromSpans(shapeSpans([...Array.from({ length: 99 }, () => [0, 99]), [3, 96]], 0), 100, 0, 100);
  assert.deepEqual(box.filter(([, y]) => y === 1).map(([x]) => x).sort(), [0, 1]);
});

test('the text area is the largest rectangle inside the shape', () => {
  const near = (a, b, d = 0.04) => Math.abs(a - b) <= d;
  const e = g.innerRect(shapeSpans(ellipseRows(200, 140), 37), 140, 37, 200);
  assert.ok(near(e.w, 0.707, 0.06) && near(e.h, 0.707, 0.06), JSON.stringify(e));
  assert.ok(near(e.x + e.w / 2, 0.5) && near(e.y + e.h / 2, 0.5), JSON.stringify(e));
  // A tail below the body: the text area stays in the body.
  const tail = [...ellipseRows(200, 160), ...Array.from({ length: 40 }, () => [90, 110])];
  const t = g.innerRect(shapeSpans(tail, 0), 200, 0, 200);
  assert.ok(t.y + t.h <= 160 / 200 + 0.01 && t.w > 0.6, JSON.stringify(t));
  assert.deepEqual(g.innerRect(shapeSpans(Array.from({ length: 50 }, () => [0, 99]), 5), 50, 5, 100), { x: 0, y: 0, w: 1, h: 1 });
});
