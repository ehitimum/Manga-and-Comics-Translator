// Scoring for the real-page benchmark. Pure functions: no files, no browser.
//
// Ground truth (one JSON per page image): { regions: [{ x, y, w, h, text, kind, ignore? }], tags?, verified? }
//   kind: 'bubble' | 'narration' (boxed captions) | 'art' (text drawn on the art, signs) | 'sfx'.
//   Sound effects and regions marked ignore are not scored, and reading them is not a false positive.
// Engine output: { candidates: [{ x, y, w, h }], found: [{ x, y, w, h, text, from }] }, in image pixels.

export const KINDS = ['bubble', 'narration', 'art', 'sfx'];

// Text is compared without spaces, punctuation and width differences, so ！ vs ! or … vs ... don't count.
export const norm = s => String(s ?? '').normalize('NFKC').replace(/[\s、。，．！？!?…‥「」『』【】・ー〜~.,:;'"()（）`\-—―♪♡❤]/gu, '');

export function lev(a, b) {
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

// 1 = identical, 0 = nothing in common (or nothing read).
export function similarity(truth, read) {
  const a = norm(truth), b = norm(read);
  if (!a.length && !b.length) return 1;
  return Math.max(0, 1 - lev(a, b) / Math.max(a.length, b.length));
}

const inter = (a, b) => {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
};
// A box belongs to a region when it lies mostly inside it, or covers most of it (a bubble box drawn around
// a tighter text box, or the other way round).
export function overlap(box, region) {
  const i = inter(box, region);
  return i ? Math.max(i / (box.w * box.h), i / (region.w * region.h)) : 0;
}
export function bestRegion(box, regions, min = 0.5) {
  let best = -1, value = min;
  regions.forEach((r, k) => { const v = overlap(box, r); if (v >= value) { value = v; best = k; } });
  return best;
}

export const scored = r => !r.ignore && r.kind !== 'sfx';

// Score one page. Returns totals and a line per ground-truth region.
export function scorePage(truth, output, { readAt = 0.8 } = {}) {
  const regions = truth.regions || [];
  const found = output.found || [];
  const boxes = [...(output.candidates || []), ...found.filter(f => f.from === 'detector')];
  const detectedBy = regions.map(() => false);
  for (const b of boxes) { const k = bestRegion(b, regions); if (k >= 0) detectedBy[k] = true; }
  const texts = regions.map(() => []);
  let falsePositives = 0;
  const extra = [];
  for (const f of found) {
    const k = bestRegion(f, regions);
    if (k >= 0) texts[k].push(f.text);
    else { falsePositives++; extra.push(f.text); }
  }
  const lines = [];
  for (const [k, r] of regions.entries()) {
    if (!scored(r)) continue;
    const got = texts[k].join('');
    const truthChars = norm(r.text).length;
    lines.push({
      kind: r.kind || 'bubble', truth: r.text, got, detected: detectedBy[k] || texts[k].length > 0,
      similarity: similarity(r.text, got), errors: lev(norm(r.text), norm(got)), chars: truthChars,
    });
  }
  return { ...totals(lines, readAt), falsePositives, lines, extra };
}

// Sums over regions (also used across pages): detection and reading rates, mean similarity, character error rate.
export function totals(lines, readAt = 0.8) {
  const n = lines.length;
  const sum = f => lines.reduce((s, l) => s + f(l), 0);
  const chars = sum(l => l.chars);
  const byKind = {};
  for (const kind of KINDS) {
    const ls = lines.filter(l => l.kind === kind);
    if (ls.length) byKind[kind] = { regions: ls.length, detected: ls.filter(l => l.detected).length, read: ls.filter(l => l.similarity >= readAt).length };
  }
  return {
    regions: n,
    detected: lines.filter(l => l.detected).length,
    read: lines.filter(l => l.similarity >= readAt).length,
    similarity: n ? sum(l => l.similarity) / n : 0,
    // Character error rate: edits needed per character of the true text (missed text counts in full).
    cer: chars ? Math.min(1, sum(l => l.errors) / chars) : 0,
    byKind,
  };
}

// Totals over several scored pages.
export function summarize(pages) {
  const lines = pages.flatMap(p => p.score.lines);
  return { pages: pages.length, ...totals(lines), falsePositives: pages.reduce((s, p) => s + p.score.falsePositives, 0),
    ms: pages.reduce((s, p) => s + (p.timings?.total || 0), 0) };
}
