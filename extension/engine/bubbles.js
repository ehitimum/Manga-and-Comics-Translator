import { dropContainers, erodeTone, glyphScale, hashBytes, innerRect, intersection, orientationFromInk, outlineFromSpans, rubyRuns, runsWithPositions, shapeCover, shapeOf, smooth, spanAt } from './geometry.js';

const lum = (d, i) => (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;

// Where to look. A page is scanned whole, scaled to `maxSide`. A tall strip (or a very wide image) scaled that
// way would shrink its bubbles below the minimum size, so it is scanned in overlapping tiles 1.5× its short
// side long, each overlapping the next by half: a bubble up to 0.75× the strip's width tall is whole in one.
export function detectionTiles(width, height, maxSide = 1200) {
  const long = Math.max(width, height), short = Math.min(width, height);
  if (long <= maxSide || long <= short * 2) return [{ x: 0, y: 0, w: width, h: height }];
  const length = Math.round(short * 1.5), stride = Math.round(short * 0.75);
  const starts = [];
  for (let at = 0; at + length < long; at += stride) starts.push(at);
  starts.push(long - length);
  return starts.map(at => (height >= width ? { x: 0, y: at, w: width, h: length } : { x: at, y: 0, w: length, h: height }));
}

const iou = (a, b) => {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? (w * h) / (a.w * a.h + b.w * b.h - w * h) : 0;
};

// Find enclosed light (or dark) interiors. Each candidate keeps its per-row spans so the OCR crop
// can be masked to the bubble's real shape instead of a fixed rectangle.
// allowEdges: keep bubbles cut by one image edge (a screen capture), flagged `partial`.
export function detectBubbles(image, { maxSide = 1200, limit = 24, allowEdges = false } = {}) {
  const tiles = detectionTiles(image.width, image.height, maxSide);
  const found = [];
  for (const tile of tiles) {
    // Overlapping tiles see the same bubble whole; keep it once.
    for (const c of detectInTile(image, tile, { maxSide, allowEdges })) if (!found.some(f => iou(f, c) > 0.6)) found.push(c);
  }
  const kept = dropContainers(found).sort((a, b) => b.w * b.h - a.w * a.h).slice(0, limit * Math.ceil(tiles.length / 2));
  // A region that wraps part of the way round a bubble (a background, a neighbouring bubble's odd shape) would
  // take that bubble's text into its own crop: its crop leaves that bubble out. Only a bubble-like (smooth)
  // shape is left out, never a ragged patch of art that may overlap a bubble's text. Of two overlapping shapes,
  // the one that lies more inside the other is left out (never the other way round, or the bubble would blank
  // its own text where the background's rows reach across it).
  for (const b of kept) {
    const holes = kept.filter(o => o !== b && intersection(b, o) && smooth(o) &&
      shapeCover(b, o) > 0.05 && shapeCover(b, o) > shapeCover(o, b));
    if (holes.length) b.holes = holes;
  }
  return kept;
}

function detectInTile(image, tile, { maxSide, allowEdges }) {
  const scale = Math.min(1, maxSide / Math.max(tile.w, tile.h));
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(tile.w * scale)), Math.max(1, Math.round(tile.h * scale)));
  const { width, height } = canvas;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(image, tile.x, tile.y, tile.w, tile.h, 0, 0, width, height);
  // A tile side inside the image cuts bubbles that the neighbouring tile sees whole.
  const inner = { left: tile.x > 0, top: tile.y > 0, right: tile.x + tile.w < image.width, bottom: tile.y + tile.h < image.height };
  const { data } = context.getImageData(0, 0, width, height);
  const total = width * height;
  const raw = new Uint8Array(total);
  for (let i = 0; i < total; i++) { const l = lum(data, i); raw[i] = l >= 232 ? 1 : l <= 45 ? 2 : 0; }
  const mask = erodeTone(erodeTone(raw, width, height, 1), width, height, 2);
  const queue = new Int32Array(total);
  const found = [];
  for (let index = 0; index < total; index++) {
    const tone = mask[index];
    if (!tone) continue;
    mask[index] = 0; queue[0] = index;
    let size = 1, left = width, right = 0, top = height, bottom = 0;
    for (let c = 0; c < size; c++) {
      const p = queue[c], x = p % width, y = (p / width) | 0;
      if (x < left) left = x; if (x > right) right = x;
      if (y < top) top = y; if (y > bottom) bottom = y;
      if (x > 0 && mask[p - 1] === tone) { mask[p - 1] = 0; queue[size++] = p - 1; }
      if (x < width - 1 && mask[p + 1] === tone) { mask[p + 1] = 0; queue[size++] = p + 1; }
      if (y > 0 && mask[p - width] === tone) { mask[p - width] = 0; queue[size++] = p - width; }
      if (y < height - 1 && mask[p + width] === tone) { mask[p + width] = 0; queue[size++] = p + width; }
    }
    const w = right - left + 1, h = bottom - top + 1;
    // Edge = cut off by the image border. Captures may keep one cut edge (the text is often still whole);
    // the bubble is re-read once it is fully on screen.
    const atLeft = left === 0, atTop = top === 0, atRight = right === width - 1, atBottom = bottom === height - 1;
    if ((atLeft && inner.left) || (atTop && inner.top) || (atRight && inner.right) || (atBottom && inner.bottom)) continue;
    const edges = atLeft + atTop + atRight + atBottom;
    if (size < 400 || w < 25 || h < 25 || size / (w * h) < 0.4 || edges > (allowEdges ? 1 : 0) ||
        size > total * (edges ? 0.15 : 0.35)) continue;
    const spans = new Int32Array(h * 2).fill(-1);
    for (let c = 0; c < size; c++) {
      const p = queue[c], r = ((p / width) | 0) - top, x = p % width;
      if (spans[r * 2] < 0 || x < spans[r * 2]) spans[r * 2] = x;
      if (x > spans[r * 2 + 1]) spans[r * 2 + 1] = x;
    }
    // Shape is judged on the filled outline, so dense text and furigana inside do not count against it.
    let filled = 0;
    for (let r = 0; r < h; r++) if (spans[r * 2] >= 0) filled += spans[r * 2 + 1] - spans[r * 2] + 1;
    if (filled / (w * h) < (edges ? 0.65 : 0.58)) continue;
    found.push({
      x: tile.x + left / scale, y: tile.y + top / scale, w: w / scale, h: h / scale,
      left, top, sw: w, sh: h, spans, scale, ox: tile.x, oy: tile.y, dark: tone === 2, shape: shapeOf(filled / (w * h)), partial: edges > 0,
    });
  }
  return found;
}

// Masked, padded, inverted-if-dark, glyph-normalised crop of one candidate.
// Returns null when the bubble holds no ink.
export function bubbleCrop(source, b, { pad = 16, minInk = 0.004 } = {}) {
  const s = b.scale, ox = b.ox || 0, oy = b.oy || 0; // spans are in the detection tile's scaled pixels
  const X = Math.floor(b.x), Y = Math.floor(b.y), W = Math.ceil(b.w), H = Math.ceil(b.h);
  const canvas = new OffscreenCanvas(W + pad * 2, H + pad * 2);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = b.dark ? '#000' : '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (let r = 0; r < b.sh; r++) {
    const x0 = b.spans[r * 2], x1 = b.spans[r * 2 + 1];
    if (x0 < 0) continue;
    // Spans come from the eroded mask, so they already sit a pixel inside the outline.
    const sx = ox + Math.floor(x0 / s), ex = ox + Math.ceil((x1 + 1) / s);
    const sy = oy + Math.floor((b.top + r) / s), ey = oy + Math.ceil((b.top + r + 1) / s);
    if (ex > sx) ctx.drawImage(source, sx, sy, ex - sx, ey - sy, sx - X + pad, sy - Y + pad, ex - sx, ey - sy);
  }
  // Other candidates inside this one's rows are blanked, with their outline (`grow` pixels round them).
  for (const o of b.holes || []) {
    const grow = 4, top = Math.floor(o.y), bottom = Math.ceil(o.y + o.h);
    for (let y = top - grow; y < bottom + grow; y++) {
      const s = spanAt(o, Math.min(bottom - 1, Math.max(top, y)) + 0.5);
      if (s) ctx.fillRect(Math.floor(s[0]) - grow - X + pad, y - Y + pad, Math.ceil(s[1] - s[0]) + grow * 2, 1);
    }
  }
  if (b.dark) {
    ctx.globalCompositeOperation = 'difference';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.globalCompositeOperation = 'source-over';
  }
  const { width: cw, height: ch } = canvas;
  const { data } = ctx.getImageData(0, 0, cw, ch);
  const colInk = new Uint16Array(cw), rowInk = new Uint16Array(ch);
  let ink = 0, x0 = cw, y0 = ch, x1 = -1, y1 = -1;
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    if (lum(data, y * cw + x) < 110) {
      ink++; colInk[x]++; rowInk[y]++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  if (ink / (W * H) < minInk) return null;
  const orientation = orientationFromInk(x1 - x0 + 1, y1 - y0 + 1);
  const vertical = orientation === 'v';
  // Column widths (vertical) or line heights (horizontal) approximate the glyph size.
  const runs = runsWithPositions(vertical ? colInk : rowInk, 2);
  // Blank out furigana: thin columns beside the main text confuse Tesseract.
  const ruby = rubyRuns(runs);
  if (ruby.length) {
    ctx.fillStyle = '#fff';
    for (const r of ruby) vertical ? ctx.fillRect(r.start, 0, r.len, ch) : ctx.fillRect(0, r.start, cw, r.len);
  }
  const k = glyphScale(runs.filter(r => !ruby.includes(r)).map(r => r.len));
  let out = canvas;
  if (Math.abs(k - 1) > 0.08) {
    out = new OffscreenCanvas(Math.max(8, Math.round(cw * k)), Math.max(8, Math.round(ch * k)));
    const o = out.getContext('2d');
    o.imageSmoothingQuality = 'high';
    o.drawImage(canvas, 0, 0, out.width, out.height);
  }
  // Coarse fingerprint for the crop cache: 24x24 grey, quantised to 16 levels.
  const thumb = new OffscreenCanvas(24, 24);
  const t = thumb.getContext('2d', { willReadFrequently: true });
  t.drawImage(canvas, 0, 0, 24, 24);
  const td = t.getImageData(0, 0, 24, 24).data;
  const bytes = new Uint8Array(24 * 24 + 4);
  for (let i = 0; i < 576; i++) bytes[i] = lum(td, i) >> 4;
  bytes.set([cw & 255, cw >> 8, ch & 255, ch >> 8], 576);
  return {
    canvas: out, scale: k, originX: X - pad, originY: Y - pad, vertical, ink: ink / (W * H),
    hash: hashBytes(bytes),
    bubble: { x: X, y: Y, w: W, h: H, dark: b.dark, shape: b.shape, partial: b.partial || undefined,
      outline: outlineFromSpans(b.spans, b.sh, b.left, b.sw), inner: innerRect(b.spans, b.sh, b.left, b.sw) },
    furigana: ruby.length, runs: runs.map(r => r.len),
  };
}
