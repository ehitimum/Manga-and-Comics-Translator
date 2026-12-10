// Pure helpers shared by the engine and tests. No DOM or extension APIs here.

export const area = r => Math.max(0, r.w) * Math.max(0, r.h);

export function intersection(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

// Share of `a` covered by `b`.
export const coverage = (a, b) => (area(a) ? intersection(a, b) / area(a) : 0);

export const contains = (outer, inner) => outer !== inner &&
  inner.x >= outer.x && inner.y >= outer.y &&
  inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;

// Where a candidate's shape lies on page row `y`: [x0, x1] in page pixels, or null. A candidate keeps the
// left and right ends of its interior on each row (`spans`, in its detection tile's scaled pixels); a plain
// box without spans is its own shape.
export function spanAt(b, y) {
  if (!b.spans) return y >= b.y && y < b.y + b.h ? [b.x, b.x + b.w] : null;
  const r = Math.floor((y - (b.oy || 0)) * b.scale) - b.top;
  if (r < 0 || r >= b.sh || b.spans[r * 2] < 0) return null;
  return [(b.ox || 0) + b.spans[r * 2] / b.scale, (b.ox || 0) + (b.spans[r * 2 + 1] + 1) / b.scale];
}

// Share of `inner`'s shape that lies within `outer`'s, sampled over its rows (0–1). A background region
// surrounds a bubble on every row; a patch that only sits in a corner of a bubble's box is outside its shape.
export function shapeCover(outer, inner, samples = 24) {
  let total = 0, inside = 0;
  for (let i = 0; i < samples; i++) {
    const y = inner.y + ((i + 0.5) * inner.h) / samples, s = spanAt(inner, y);
    if (!s) continue;
    const o = spanAt(outer, y);
    total += s[1] - s[0];
    if (o) inside += Math.max(0, Math.min(o[1], s[1]) - Math.max(o[0], s[0]));
  }
  return total ? inside / total : 0;
}

// How much a shape's left and right edges jump from row to row (detection pixels per row). A bubble's
// outline is smooth (about 1, a spiky one under 2); the gap between the glyphs of a text, or a patch of
// art, is ragged (3 or more).
export function roughness(b) {
  if (!b.spans) return 0;
  let sum = 0, n = 0;
  for (let r = 1; r < b.sh; r++) {
    const a = r * 2, p = a - 2;
    if (b.spans[a] < 0 || b.spans[p] < 0) continue;
    sum += Math.abs(b.spans[a] - b.spans[p]) + Math.abs(b.spans[a + 1] - b.spans[p + 1]);
    n++;
  }
  return n ? sum / n : 0;
}
export const smooth = b => roughness(b) <= 2.5;

// Candidates that lie one inside another. A background region (sky, a white floor, screentone gaps) that
// surrounds a bubble is dropped. But a light gap between the glyphs of a text, inside a bubble, is not a
// bubble: it is dropped and the bubble kept. A candidate that only sits in a corner of another's box,
// outside its shape, is a different region and both stay.
export function dropContainers(boxes) {
  const drop = new Set();
  for (const outer of boxes) for (const inner of boxes) {
    if (!contains(outer, inner) || shapeCover(outer, inner) < 0.9) continue;
    drop.add(smooth(inner) ? outer : inner);
  }
  return boxes.filter(b => !drop.has(b));
}

// Skip candidates mostly covered by an exclusion zone (already translated, or our own UI).
export const isExcluded = (box, zones = [], threshold = 0.3) => zones.some(z => coverage(box, z) > threshold);

// Japanese manga text is vertical unless the ink is clearly wider than tall.
export const orientationFromInk = (inkW, inkH) => (inkW > inkH * 1.3 ? 'h' : 'v');

// Manga reading order: rows top to bottom, right to left inside a row.
export function readingOrder(boxes) {
  const rows = [];
  for (const b of [...boxes].sort((p, q) => p.y - q.y)) {
    const row = rows.find(r => b.y < r.bottom - Math.min(r.height, b.h) * 0.5);
    if (row) { row.items.push(b); row.bottom = Math.max(row.bottom, b.y + b.h); }
    else rows.push({ bottom: b.y + b.h, height: b.h, items: [b] });
  }
  return rows.flatMap(r => r.items.sort((p, q) => (q.x + q.w) - (p.x + p.w)));
}

// Lengths of consecutive runs above `min` in a projection profile.
export function inkRuns(profile, min = 1) {
  const runs = [];
  let run = 0;
  for (const v of profile) {
    if (v >= min) run++;
    else if (run) { runs.push(run); run = 0; }
  }
  if (run) runs.push(run);
  return runs;
}

export function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

// Scale so a text line/column is about `target` px thick. Tesseract read the benchmark best near 18 px.
export function glyphScale(runs, target = 18) {
  const usable = runs.filter(r => r >= 4);
  if (!usable.length) return 1;
  return Math.min(1.6, Math.max(0.35, target / median(usable)));
}

// Largest size in [min, max] for which fits(size) is true (fits must be monotonic). Returns min if none fit.
export function fitFontSize(fits, min = 9, max = 28) {
  let lo = min, hi = max, best = min;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fits(mid)) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return best;
}

// Elliptical bubbles fill ~π/4 of their bounding box; rectangles (narration boxes) close to 1.
export const shapeOf = fillRatio => (fillRatio < 0.88 ? 'ellipse' : 'rect');

// 64-bit FNV-1a over bytes, as hex. Used for crop cache keys.
export function hashBytes(bytes) {
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    h1 = Math.imul(h1 ^ bytes[i], 0x01000193);
    h2 = Math.imul(h2 ^ bytes[i] ^ (i & 0xff), 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

export class LRU {
  constructor(limit = 400) { this.limit = limit; this.map = new Map(); }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key); this.map.set(key, value);
    return value;
  }
  set(key, value) {
    this.map.delete(key); this.map.set(key, value);
    while (this.map.size > this.limit) this.map.delete(this.map.keys().next().value);
  }
  get size() { return this.map.size; }
}


// Runs above `min` in a projection profile, with positions: [{ start, len }].
export function runsWithPositions(profile, min = 1) {
  const runs = [];
  let start = -1;
  for (let i = 0; i <= profile.length; i++) {
    const on = i < profile.length && profile[i] >= min;
    if (on && start < 0) start = i;
    if (!on && start >= 0) { runs.push({ start, len: i - start }); start = -1; }
  }
  return runs;
}

// Furigana (reading aids) form thin columns/lines right beside the main text. Main-text thickness is taken
// from the thickest runs (furigana can be as many runs as the text itself). Returns the runs to blank out.
export function rubyRuns(runs, ratio = 0.6) {
  if (runs.length < 2) return [];
  const widest = Math.max(...runs.map(r => r.len));
  const main = median(runs.map(r => r.len).filter(l => l >= widest * 0.75));
  if (main < 6) return [];
  const isMain = r => r.len >= main * ratio;
  return runs.filter((r, i) => !isMain(r) && [runs[i - 1], runs[i + 1]].some(n => n && isMain(n) &&
    Math.min(Math.abs(n.start + n.len - r.start), Math.abs(r.start + r.len - n.start)) <= main * 0.5));
}

// Light pixels survive only if all 8 neighbours are light too. Seals 1–2 px gaps in thin bubble outlines,
// so a bubble's inside no longer leaks into a pale page, and dissolves screentone lattices.
export function erodeTone(mask, width, height, tone = 1) {
  const out = mask.slice();
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x;
    if (mask[i] !== tone) continue;
    if (x === 0 || y === 0 || x === width - 1 || y === height - 1) continue;
    if (mask[i - 1] !== tone || mask[i + 1] !== tone || mask[i - width] !== tone || mask[i + width] !== tone ||
        mask[i - width - 1] !== tone || mask[i - width + 1] !== tone || mask[i + width - 1] !== tone || mask[i + width + 1] !== tone) out[i] = 0;
  }
  return out;
}

// ---- a bubble's real shape, for its overlay. `spans` holds [x0, x1] per row of the candidate (-1 where a row is
// empty), in the detection tile's pixels; the candidate's box starts at column `left` and is `sw` wide, `sh` tall.
// Both functions answer in fractions of that box, so the overlay can scale them to any zoom.
const rowsOf = (spans, sh) => {
  const rows = [];
  for (let r = 0; r < sh; r++) if (spans[r * 2] >= 0) rows.push({ r, x0: spans[r * 2], x1: spans[r * 2 + 1] + 1 });
  return rows;
};
const frac = v => Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000;

// The outline as at most `maxPoints` points, clockwise from the top left: the left edge going down, the right
// edge coming up. Each point takes the widest row of the band it stands for, so the straight lines between points
// never cut into the bubble (a box's corner, where the last word's full stop sits). Empty when there are no rows.
export function outlineFromSpans(spans, sh, left, sw, maxPoints = 24) {
  const rows = rowsOf(spans, sh);
  if (!rows.length || !sw || !sh) return [];
  const n = Math.max(2, Math.min(rows.length, Math.floor(maxPoints / 2)));
  const at = Array.from({ length: n }, (_, i) => Math.round((i * (rows.length - 1)) / (n - 1)));
  const points = at.map((p, i) => {
    const band = rows.slice(i ? Math.floor((at[i - 1] + p) / 2) : 0, i < n - 1 ? Math.ceil((p + at[i + 1]) / 2) + 1 : rows.length);
    const y = (i === 0 ? rows[p].r : i === n - 1 ? rows[p].r + 1 : rows[p].r + 0.5) / sh;
    return { y: frac(y), x0: frac((Math.min(...band.map(b => b.x0)) - left) / sw), x1: frac((Math.max(...band.map(b => b.x1)) - left) / sw) };
  });
  return [...points.map(q => [q.x0, q.y]), ...points.reverse().map(q => [q.x1, q.y])];
}

// The largest axis-aligned rectangle inside the shape: where the overlay's text goes. Rows are sampled (about
// 64 of them), so a large bubble costs the same as a small one.
export function innerRect(spans, sh, left, sw) {
  const rows = rowsOf(spans, sh);
  if (!rows.length || !sw || !sh) return { x: 0, y: 0, w: 1, h: 1 };
  const step = Math.max(1, Math.round(rows.length / 64));
  const sample = rows.filter((_, i) => i % step === 0 || i === rows.length - 1);
  let best = { area: -1 };
  for (let i = 0; i < sample.length; i++) {
    let x0 = -Infinity, x1 = Infinity;
    for (let j = i; j < sample.length; j++) {
      if (j > i && sample[j].r - sample[j - 1].r > step) break; // a gap: the shape is not one piece here
      x0 = Math.max(x0, sample[j].x0); x1 = Math.min(x1, sample[j].x1);
      if (x1 <= x0) break;
      const top = sample[i].r, bottom = sample[j].r + 1;
      const area = (x1 - x0) * (bottom - top);
      if (area > best.area) best = { area, x0, x1, top, bottom };
    }
  }
  return { x: frac((best.x0 - left) / sw), y: frac(best.top / sh), w: frac((best.x1 - best.x0) / sw), h: frac((best.bottom - best.top) / sh) };
}
