// Find and read the Japanese text on one image: bubble detection → masked crops → OCR, and in Accurate mode
// the learned detector + manga-ocr for what the heuristic missed. No translation and no extension APIs, so the
// engine and the real-page benchmark (tests/real-pages) run exactly the same code.
import { detectBubbles, bubbleCrop } from './bubbles.js';
import { extractRegions, bubbleText, japaneseCount } from './regions.js';
import { coverage, isExcluded, readingOrder, spanAt } from './geometry.js';

// pool: an OcrPool. accurate: the accurate.js module when Accurate mode is on and installed, else null.
// cache: optional LRU of crop hash -> read. stats/timings: counters and milliseconds per stage, filled in.
// Returns { candidates, entries, extras }: entries are read bubbles in reading order, extras the regions
// Accurate mode added. Each has { box, read: { text, confidence } }.
export async function readPage(source, {
  pool, accurate = null, exclude = [], allowEdges = false, cache = null,
  stats = {}, timings = {}, alive = () => true, status = () => {},
} = {}) {
  const bump = k => { stats[k] = (stats[k] || 0) + 1; };
  let t = performance.now();
  const lap = k => { const now = performance.now(); timings[k] = (timings[k] || 0) + now - t; t = now; };

  status('Finding speech bubbles…');
  const candidates = detectBubbles(source, { allowEdges });
  lap('detect');
  const prepared = [];
  for (const candidate of candidates) {
    if (isExcluded(candidate, exclude)) continue;
    const crop = bubbleCrop(source, candidate);
    if (crop) prepared.push({ ...crop, candidate, x: crop.bubble.x, y: crop.bubble.y, w: crop.bubble.w, h: crop.bubble.h });
  }
  const ordered = readingOrder(prepared);
  lap('crop');

  // Accurate mode: the learned detector says where there is text. manga-ocr always answers with a fluent line,
  // even for a face or a shirt, so it only reads where the detector found text.
  let regions = [];
  if (accurate && alive()) {
    status('Looking for text…');
    regions = await accurate.detectRegions(source).catch(() => []);
    lap('accurate');
  }
  const textBoxes = regions.filter(r => r.label === 'text_bubble' || r.label === 'text_free');
  // A text box counts for a bubble when it lies in the bubble's own shape: not in a corner of its box outside the
  // outline, and not inside another bubble it wraps round (a background region holds no text of its own).
  const inShape = (b, x, y) => { const s = spanAt(b, y); return !!s && x >= s[0] && x <= s[1]; };
  const inCandidate = (crop, t) => {
    const x = t.x + t.w / 2, y = t.y + t.h / 2, c = crop.candidate;
    return coverage(t, crop.bubble) > 0.5 && inShape(c, x, y) && !(c.holes || []).some(h => inShape(h, x, y));
  };
  const hasText = crop => textBoxes.some(t => inCandidate(crop, t));
  // manga-ocr reads a 224×224 picture. A bubble is read from its own crop (masked, furigana removed). But when the
  // detector sees two or more bubbles inside one candidate (touching bubbles found as one shape), the whole crop
  // squeezed to that size comes out as invented words: each of those bubbles is read through its text box instead,
  // and the texts are joined in reading order. Text boxes alone don't decide it: the detector often boxes one text
  // twice, or boxes a sound effect inside a bubble.
  const readAccurate = async crop => {
    const bubbles = regions.filter(r => r.label === 'bubble' && inCandidate(crop, r));
    const chosen = bubbles.length < 2 ? [] : readingOrder(bubbles).map(b => regions
      .filter(t => t.label === 'text_bubble' && coverage(t, b) > 0.8 && inCandidate(crop, t))
      .sort((p, q) => q.w * q.h - p.w * p.h)[0]).filter(Boolean);
    // A weak extra "bubble" can hold part of another bubble's text: a box mostly inside a larger one is that text again.
    const texts = chosen.filter((t, i) => chosen.indexOf(t) === i &&
      !chosen.some(u => u !== t && u.w * u.h > t.w * t.h && coverage(t, u) > 0.5));
    const parts = [];
    for (const t of texts.length >= 2 ? texts : []) {
      bump('accurateJobs');
      const part = await accurate.readText(source, t).catch(() => null);
      if (part && japaneseCount(part.text)) parts.push(part);
    }
    if (parts.length < 2) { bump('accurateJobs'); return accurate.readText(crop.canvas).catch(() => null); }
    const length = parts.reduce((n, p) => n + p.text.length, 0);
    return { text: parts.map(p => p.text).join(''), confidence: parts.reduce((n, p) => n + p.confidence * p.text.length, 0) / length };
  };

  // Read every bubble (warm pool, crop cache), keeping reading order.
  if (ordered.length) status(`Reading ${ordered.length} bubble${ordered.length === 1 ? '' : 's'}…`);
  const reads = await Promise.all(ordered.map(async crop => {
    if (!alive()) return null;
    const key = crop.hash + (accurate ? 'a' : '');
    let read = cache?.get(key);
    if (read !== undefined) { bump('cacheHits'); return read; }
    bump('ocrJobs');
    const data = await pool.recognize(crop.canvas, crop.vertical);
    read = bubbleText(extractRegions(data, 55, { vertical: crop.vertical }), crop.vertical);
    // manga-ocr reads stylised manga lettering far better; prefer it unless Tesseract is sure. Tesseract's
    // confidence is often 70–85 on a misread (剣 as 食, ナズノ as ママ), so below 90 it is not sure.
    if (accurate && (!read || read.confidence < 90) && hasText(crop)) {
      const second = await readAccurate(crop);
      if (second && japaneseCount(second.text)) read = second;
    }
    cache?.set(key, read);
    return read;
  }));
  lap('ocr');
  // In Accurate mode a "bubble" the detector sees no text in is a face, a shirt or a blank patch: Tesseract's
  // reading of it is debris.
  const entries = ordered.map((crop, i) => ({ id: i, box: { ...crop.bubble }, read: reads[i], crop }))
    .filter(e => e.read && japaneseCount(e.read.text) && (!accurate || hasText(e.crop)))
    .map(({ crop, ...e }) => e);

  // Accurate mode: the learned detector finds what the heuristic missed — grey or textured bubbles,
  // narration and text drawn on the art — and manga-ocr reads each one.
  const extras = [];
  if (accurate && alive()) {
    const known = [...candidates, ...exclude];
    for (const r of regions) {
      if (r.label === 'text_bubble' || !alive()) continue;
      if (known.some(k => coverage(r, k) > 0.3 || coverage(k, r) > 0.5)) continue;
      // A bubble is read through the text box inside it; an empty bubble shape (or a face, a shirt) is skipped.
      const inner = r.label === 'bubble' && regions.find(q => q.label === 'text_bubble' && coverage(q, r) > 0.8);
      if (r.label === 'bubble' && !inner) continue;
      bump('accurateJobs');
      const read = await accurate.readText(source, inner || r).catch(() => null);
      if (read && japaneseCount(read.text)) {
        extras.push({ id: 1000 + extras.length, read,
          box: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h), shape: r.label === 'bubble' ? 'ellipse' : 'rect', dark: isDark(source, r) } });
      }
    }
    lap('accurate');
  }
  return { candidates, entries, extras };
}

// Average brightness of a region decides white-on-black overlays.
export function isDark(source, r) {
  const c = new OffscreenCanvas(16, 16), g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(source, r.x, r.y, r.w, r.h, 0, 0, 16, 16);
  const d = g.getImageData(0, 0, 16, 16).data;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
  return sum / 256 < 100;
}
