const japanese = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/gu;

export const japaneseCount = text => text.match(japanese)?.length || 0;

// ---- OCR clean-up. Tesseract reads vertical manga punctuation in predictable wrong ways (!! as リ or 川,
// …… as :::), and picks up debris from bubble outlines and art (|, <, TH). These rules undo that.
const CONTENT = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;
const contentCount = text => [...text].filter(ch => CONTENT.test(ch) && ch !== 'ー').length;
// ASCII symbols that never appear in manga lettering as Tesseract reads it.
const DEBRIS = /[<>|\\{}=_^`()[\]/;"]/g;

// One line (column, in vertical text) of OCR output.
export function cleanLine(text) {
  return String(text ?? '').replace(/\s+/gu, '')
    .replace(/~/g, '〜')
    .replace(/[:：]{2,}|[・･]{2,}|\.{2,}|[:：]?[…‥]+[:：]?/gu, '……')
    .replace(DEBRIS, '')
    .replace(/^[、。，．・,.\-]+/u, '')   // no line starts with these in Japanese typesetting
    .replace(/-+$/u, '');
}

// Lines of one paragraph → its text. A line with no Japanese keeps only its ! and ? (the "2?" of a misread
// question mark, a stray "TH"). The end of the text gets the usual vertical-punctuation fixes.
export function cleanText(lines) {
  const text = lines.map(cleanLine).map(l => (contentCount(l) ? l : l.replace(/[^!?！？…]/gu, ''))).join('');
  return text
    .replace(/(?<=[\p{Script=Hiragana}\p{Script=Han}ー〜…!?！？])(?:リ|川|ll|ii|II)([!?！？]*)$/u, '!!$1')
    .replace(/(?<=[\p{Script=Hiragana}…])[239]\.?([?？]?)$/u, '?');
}

// Text lines in a crop scaled to ~`glyph` px glyphs are that thick, with glyphs about as long as they are
// thick. Debris read from outlines, hair or screentone rarely is.
const lineShape = (line, vertical) => {
  const w = line.bbox.x1 - line.bbox.x0, h = line.bbox.y1 - line.bbox.y0;
  const count = [...cleanLine(line.text)].length || 1;
  const thick = vertical ? w : h;
  return { thick, pitch: (vertical ? h : w) / count, count };
};
const textLike = (shapes, glyph) => shapes.length > 0 && shapes.every(s => s.count >= 2 &&
  s.thick >= glyph * 0.8 && s.thick <= glyph * 1.35 && s.pitch / s.thick >= 0.75 && s.pitch / s.thick <= 1.5);

// Paragraphs from Tesseract's block output, cleaned. A single character (え？, は？) is kept when the
// crop is a whole bubble and Tesseract is confident; otherwise two characters are required.
// With `vertical` known (crops scaled to `glyph` px text): lines much thinner than the text beside them are
// dropped as debris, and a low-confidence paragraph is still kept when its lines have the shape of text
// and it is all Japanese (one misread character can pull a whole paragraph's confidence to near zero).
export function extractRegions(data, minimumConfidence = 45, { singleCharConfidence = 75, vertical, glyph = 18 } = {}) {
  const geometry = vertical !== undefined;
  return (data.blocks || []).flatMap(block => block.paragraphs || []).flatMap(paragraph => {
    let lines = paragraph.lines?.length ? paragraph.lines : [{ text: paragraph.text, bbox: paragraph.bbox }];
    let shapes = geometry ? lines.map(l => lineShape(l, vertical)) : null;
    if (geometry) {
      const reference = median(shapes.filter((s, i) => contentCount(cleanLine(lines[i].text)) >= 2).map(s => s.thick));
      const keep = lines.map((l, i) => !reference || shapes[i].thick >= reference * 0.45 || /^[!?！？]+$/u.test(cleanLine(l.text)));
      lines = lines.filter((_, i) => keep[i]);
      shapes = shapes.filter((_, i) => keep[i]);
    }
    const text = cleanText(lines.map(l => l.text));
    const { x0, y0, x1, y1 } = paragraph.bbox;
    const chars = japaneseCount(text);
    const content = contentCount(text);
    const rescued = geometry && content >= 4 && content >= [...text].length * 0.8 && textLike(shapes, glyph);
    if (!chars || (chars < 2 && paragraph.confidence < singleCharConfidence) ||
        (paragraph.confidence < minimumConfidence && !rescued) || x1 - x0 < 8 || y1 - y0 < 8) return [];
    return [{ x: x0, y: y0, w: x1 - x0, h: y1 - y0, text, confidence: paragraph.confidence }];
  });
}

function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

// Join the paragraphs of one bubble in reading order: vertical columns right to left, lines top to bottom.
export function bubbleText(regions, vertical) {
  if (!regions.length) return null;
  const ordered = [...regions].sort((a, b) => vertical ? (b.x - a.x) || (a.y - b.y) : (a.y - b.y) || (a.x - b.x));
  const weight = ordered.reduce((s, r) => s + r.text.length, 0);
  return {
    text: ordered.map(r => r.text).join(''),
    confidence: ordered.reduce((s, r) => s + r.confidence * r.text.length, 0) / weight,
  };
}

function overlap(a, b) {
  const width = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return width * height / Math.min(a.w * a.h, b.w * b.h);
}

export function removeOverlaps(regions) {
  const kept = [];
  for (const region of [...regions].sort((a, b) => b.confidence - a.confidence)) {
    if (!kept.some(other => overlap(region, other) > 0.65)) kept.push(region);
    if (kept.length === 24) break;
  }
  return kept;
}

// Does this bubble's sentence carry on into the next bubble? True after a comma, ellipsis or dash, or a
// connective (…で, …けど, …から); false after closing punctuation. Endings that often finish a line on their
// own (ちょっと, いや, 私も, ほら, だけ) don't count.
const CLOSING = /[。！？!?」』）)♪]$/u;
const CONTINUING = /([、,…‥—―]|けど|けれど|から|ので|のに|たら|なら|[でがはをにてば])$/u;
export function continues(text) {
  const t = (text || '').trim();
  return !!t && !CLOSING.test(t) && CONTINUING.test(t);
}

// Join consecutive bubbles (in reading order) whose sentence continues, if they are close together.
// Entries: { box: {x,y,w,h}, read: {text} }. Returns arrays of entries; at most `max` bubbles per group.
export function groupSentences(entries, { max = 3, reach = 2.5 } = {}) {
  const near = (a, b) => {
    const dx = (a.x + a.w / 2) - (b.x + b.w / 2), dy = (a.y + a.h / 2) - (b.y + b.h / 2);
    return Math.hypot(dx, dy) <= reach * Math.max(a.w, a.h, b.w, b.h);
  };
  const groups = [];
  for (const e of entries) {
    const last = groups.at(-1), prev = last?.at(-1);
    if (prev && last.length < max && continues(prev.read.text) && near(prev.box, e.box)) last.push(e);
    else groups.push([e]);
  }
  return groups;
}

// The lines around texts lo..hi of a page (in reading order), sent to the translation server as context so it
// can tell who is speaking and what an elliptical line means: up to `n` lines before and `n` after.
export function contextAround(lines, lo, hi = lo, n = 3) {
  const before = lines.slice(Math.max(0, lo - n), lo), after = lines.slice(hi + 1, hi + 1 + n);
  return before.length || after.length ? { before, after } : null;
}

// Did a translation sent with context take in its neighbour? A small model sometimes translates a context line
// instead of its own text, so two bubbles end up saying the same thing. True when the two English texts share
// at least two content words and most of both (Dice overlap ≥ `threshold`). An echo ("Sensei…" in two
// bubbles), or a term two different sentences both use ("the designated combat area"), doesn't count.
const STOP = new Set(('the and you are for that this with have has was were but not what your will can just all its ' +
  "it's i'm you're don't they them their there then than from into out about been being would could should " +
  'very much here now our his her she him who how why when').split(' '));
const contentWords = text => new Set((String(text || '').toLowerCase().match(/[\p{L}']+/gu) || [])
  .map(w => w.replace(/^'+|'+$/g, '')).filter(w => [...w].length >= 3 && !STOP.has(w)));
export function bled(english, other, threshold = 0.5) {
  const a = contentWords(english), b = contentWords(other);
  if (a.size < 2 || b.size < 2) return false;
  const shared = [...a].filter(w => b.has(w)).length;
  return shared >= 2 && 2 * shared / (a.size + b.size) >= threshold;
}

// A sentence over several bubbles is translated as lines, one per bubble. Returns one English line per
// bubble ('' where that bubble failed), or null when the lines don't match up; the caller then translates
// those bubbles one by one. Never guesses where to cut, so text can't drift into the wrong bubble.
export function splitLines(english, count) {
  const lines = String(english ?? '').split('\n').map(s => s.trim());
  if (lines.length === count) return lines;
  const filled = lines.filter(Boolean);
  return filled.length === count ? filled : null;
}

// "タケル = Takeru" per line → { タケル: 'Takeru' }. Lines without "=" or with an empty side are ignored.
export function parseGlossary(text = '') {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*([^=#\s][^=#]*?)\s*=\s*(.+?)\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}
