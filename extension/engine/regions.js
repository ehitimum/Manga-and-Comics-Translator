const japanese = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/gu;

export const japaneseCount = text => text.match(japanese)?.length || 0;

// Paragraphs from Tesseract's block output. A single character (え？, は？) is kept when the
// crop is a whole bubble and Tesseract is confident; otherwise two characters are required.
export function extractRegions(data, minimumConfidence = 45, { singleCharConfidence = 75 } = {}) {
  return (data.blocks || []).flatMap(block => block.paragraphs || []).flatMap(paragraph => {
    const text = paragraph.text.trim().replace(/\s+/gu, '');
    const { x0, y0, x1, y1 } = paragraph.bbox;
    const chars = japaneseCount(text);
    if (!chars || (chars < 2 && paragraph.confidence < singleCharConfidence) ||
        paragraph.confidence < minimumConfidence || x1 - x0 < 8 || y1 - y0 < 8) return [];
    return [{ x: x0, y: y0, w: x1 - x0, h: y1 - y0, text, confidence: paragraph.confidence }];
  });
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
