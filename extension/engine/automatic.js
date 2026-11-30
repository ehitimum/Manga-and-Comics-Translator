import { detectBubbles, bubbleCrop } from './bubbles.js';
import { OcrPool } from './ocr.js';
import { extractRegions, bubbleText, japaneseCount, groupSentences, splitLines } from './regions.js';
import { coverage, isExcluded, LRU, readingOrder } from './geometry.js';
import { chooseTranslators, getTranslator, translationQueue } from '../providers/pageTranslation.js';
import * as accurate from './accurate.js';

export const ENGINE_VERSION = 'e6';
const pool = new OcrPool();
const crops = new LRU(500);            // crop hash -> { text, confidence } (OCR result)
const translations = new LRU(1000);    // Japanese text -> English
const latest = new Map();              // tabId -> latest capture requestId
const stats = { ocrJobs: 0, cacheHits: 0, accurateJobs: 0, images: 0, imageCacheHits: 0 };

const send = message => chrome.runtime.sendMessage(message).catch(() => {});

chrome.runtime.onMessage.addListener((request, sender, respond) => {
  if (sender.tab || sender.id !== chrome.runtime.id) return;
  const reply = promise => { promise.then(respond, e => respond({ error: e.message || String(e) })); return true; };
  switch (request.action) {
    case 'engine_warm':
      return reply((async () => {
        await pool.warm();
        await getTranslator(() => {}, { test: request.settings?.debugEchoTranslator }).catch(() => {});
        if (request.settings?.accurateMode && await accurate.isInstalled()) await accurate.warm().catch(() => {});
        return { ok: true };
      })());
    case 'engine_stats': respond({ ...stats, cachedCrops: crops.size, isolated: globalThis.crossOriginIsolated, poolSize: pool.size }); return;
    case 'engine_cancel': latest.set(request.tabId, -1); respond({ ok: true }); return;
    // Which images of a tab are on screen now (nearest first): the translation server works on those first.
    case 'engine_focus': focus.set(request.tabId, { pageId: request.pageId, keys: request.keys || [] }); pumpRefine(); respond({ ok: true }); return;
    case 'accurate_install': return reply(accurate.install(m => send({ action: 'page_translation_status', tabId: request.tabId, message: m })).then(() => ({ ok: true })));
    case 'accurate_remove': return reply(accurate.remove().then(() => ({ ok: true })));
    case 'translate_captured_page': {
      latest.set(request.tabId, request.requestId);
      return reply(translateCapture(request).then(results => ({ results })));
    }
    case 'translate_image': return reply(enqueueImage(request));
  }
});

async function translateCapture(req) {
  const source = await createImageBitmap(await (await fetch(req.image)).blob());
  try {
    const alive = () => latest.get(req.tabId) === req.requestId;
    // A capture may cut bubbles at the screen edge; keep them (flagged partial) rather than miss them.
    // It shows what is on screen, so its server work goes before everything else.
    return await runPipeline(source, req, alive, result =>
      send({ action: 'page_translation_result', tabId: req.tabId, requestId: req.requestId, result }), { allowEdges: true, rank: () => -1 });
  } finally { source.close(); }
}

// ---- source images, one at a time, nearest-to-viewport first, cached in IndexedDB
const imageQueue = [];
let imageRunning = false;
function enqueueImage(req) {
  return new Promise((resolve, reject) => {
    imageQueue.push({ req, resolve, reject });
    imageQueue.sort((a, b) => (a.req.priority ?? 0) - (b.req.priority ?? 0));
    pumpImages();
  });
}
async function pumpImages() {
  if (imageRunning) return;
  imageRunning = true;
  while (imageQueue.length) {
    const { req, resolve, reject } = imageQueue.shift();
    try { resolve(await translateImage(req)); } catch (e) { reject(e); }
  }
  imageRunning = false;
}
async function translateImage(req) {
  const cacheKey = [req.url, req.width, req.height, ENGINE_VERSION, req.settings?.accurateMode ? 'a' : 'f', req.settings?.debugEchoTranslator ? 't' : '',
    req.settings?.translatorServer ? 's' : '', JSON.stringify(req.settings?.glossary || {})].join('|');
  const hit = await idb('get', cacheKey).catch(() => null);
  if (hit) { stats.imageCacheHits++; return { results: hit, cached: true }; }
  let response;
  try {
    response = await fetch(req.url, { credentials: 'include', signal: AbortSignal.timeout(30000) });
  } catch (error) {
    // A network-level failure here almost always means CORS: the extension has no access to the image host.
    throw Error(error?.name === 'TimeoutError' ? 'timeout' : 'blocked');
  }
  if (!response.ok) throw Error('Image fetch failed: ' + response.status);
  const blob = await response.blob();
  if (!blob.type.startsWith('image/') && blob.type !== '') throw Error('Not an image');
  const source = await createImageBitmap(blob);
  try {
    if (req.width && Math.abs(source.width - req.width) > 2) throw Error('Fetched image differs from the page image');
    stats.images++;
    // The page's own reading order decides which image the translation server takes next; pages of an
    // older document in this tab are dropped.
    const alive = () => (focus.get(req.tabId)?.pageId ?? req.pageId) === req.pageId;
    const rank = () => {
      const at = focus.get(req.tabId)?.keys.indexOf(req.imageKey) ?? -1;
      return at >= 0 ? at : 1000 + (req.priority ?? 0) / 1e5;
    };
    // Cached once the server's translations are in too, so a revisit shows the final text.
    const results = await runPipeline(source, req, alive, result =>
      send({ action: 'page_translation_result', tabId: req.tabId, imageKey: req.imageKey, result }),
    { rank, onComplete: final => { if (alive()) idb('put', cacheKey, final).catch(() => {}); } });
    return { results, width: source.width, height: source.height };
  } finally { source.close(); }
}

// ---- the pipeline: detect → masked crops → OCR (pool, cached) → streamed batched translation
async function runPipeline(source, req, alive, emit, { allowEdges = false, rank = () => 0, onComplete = () => {} } = {}) {
  const settings = req.settings || {};
  const status = message => send({ action: 'page_translation_status', tabId: req.tabId, message });
  status('Finding speech bubbles…');
  const exclude = req.exclude || [];
  const prepared = [], candidates = detectBubbles(source, { allowEdges });
  for (const candidate of candidates) {
    if (isExcluded(candidate, exclude)) continue;
    const crop = bubbleCrop(source, candidate);
    if (crop) prepared.push({ ...crop, x: crop.bubble.x, y: crop.bubble.y, w: crop.bubble.w, h: crop.bubble.h });
  }
  const ordered = readingOrder(prepared);
  const useAccurate = settings.accurateMode && await accurate.isInstalled().catch(() => false);
  const { primary, fast } = await chooseTranslators(settings, status);
  const results = new Map(); // id -> latest result for this image
  const publish = (entry, english, refined) => {
    const text = (english || '').trim();
    if (!text || text === entry.read.text || !alive()) return;
    const result = { ...entry.box, id: entry.id, text, source: entry.read.text, automatic: true, ...(refined ? { refined: true } : {}) };
    results.set(entry.id, result);
    emit(result);
  };

  // 1. Read every bubble (fast: warm pool, crop cache), keeping reading order.
  if (ordered.length) status(`Reading ${ordered.length} bubble${ordered.length === 1 ? '' : 's'}…`);
  const reads = await Promise.all(ordered.map(async crop => {
    if (!alive()) return null;
    const key = crop.hash + (useAccurate ? 'a' : '');
    let read = crops.get(key);
    if (read !== undefined) { stats.cacheHits++; return read; }
    stats.ocrJobs++;
    const data = await pool.recognize(crop.canvas, crop.vertical);
    read = bubbleText(extractRegions(data, 55), crop.vertical);
    if (useAccurate && (!read || read.confidence < 60)) {
      // manga-ocr reads stylised manga lettering far better; prefer it when Tesseract is unsure.
      stats.accurateJobs++;
      const second = await accurate.readText(crop.canvas).catch(() => null);
      if (second && japaneseCount(second.text)) read = second;
    }
    crops.set(key, read);
    return read;
  }));
  const entries = ordered.map((crop, i) => ({ id: i, box: { ...crop.bubble }, read: reads[i] }))
    .filter(e => e.read && japaneseCount(e.read.text));

  // Accurate mode: the learned detector finds what the heuristic missed — grey or textured bubbles,
  // narration and text drawn on the art — and manga-ocr reads each one.
  const extras = [];
  if (useAccurate && alive()) {
    status('Looking for text outside bubbles…');
    const regions = await accurate.detectRegions(source).catch(() => []);
    const known = [...candidates, ...exclude];
    for (const r of regions) {
      if (r.label === 'text_bubble' || !alive()) continue;
      if (known.some(k => coverage(r, k) > 0.3 || coverage(k, r) > 0.5)) continue;
      // Read the text box inside a bubble when the detector found one; it is a tighter crop.
      const inner = r.label === 'bubble' && regions.find(t => t.label === 'text_bubble' && coverage(t, r) > 0.8);
      stats.accurateJobs++;
      const read = await accurate.readText(source, inner || r).catch(() => null);
      if (read && japaneseCount(read.text)) {
        extras.push({ id: 1000 + extras.length, read,
          box: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h), shape: r.label === 'bubble' ? 'ellipse' : 'rect', dark: isDark(source, r) } });
      }
    }
  }
  if (!alive()) return [...results.values()];

  // 2. Translate. For the translation server, a sentence that runs across nearby bubbles is sent as one text
  // with a line per bubble, so the model sees the whole sentence and each line comes back to its own bubble.
  const groups = [...(primary.kind === 'server' ? groupSentences(entries) : entries.map(e => [e])), ...extras.map(e => [e])];
  const joined = g => g.map(e => e.read.text).join('\n');
  const memo = (primary.cacheKey || primary.kind) + ':';
  const cached = text => translations.get(memo + text);
  let quickDone = Promise.resolve();
  if (fast) { // instant per-bubble pass while the local server works on whole sentences
    const quick = translationQueue(fast, (item, en) => { if (!results.has(item.entry.id)) publish(item.entry, en, false); });
    for (const g of groups) if (!cached(joined(g))) for (const e of g) quick.push({ text: e.read.text, entry: e });
    quickDone = quick.drain().catch(() => {});
  }
  const failed = [];
  const place = (group, english) => {
    const lines = group.length === 1 ? [english] : splitLines(english, group.length);
    if (!lines) return false;
    group.forEach((e, k) => lines[k] ? publish(e, lines[k], !!fast) : failed.push(e));
    return true;
  };
  // Where a translation failed, use the built-in translator bubble by bubble.
  const backfill = async () => {
    const missing = failed.filter(e => !results.has(e.id));
    if (!missing.length || !alive()) return;
    const backup = fast || (primary.kind === 'server' ? await getTranslator(status).catch(() => null) : null);
    if (!backup) return;
    const q = translationQueue(backup, (item, en) => publish(item.entry, en, false));
    for (const e of missing) q.push({ text: e.read.text, entry: e });
    await q.drain().catch(() => {});
  };
  const todo = [];
  for (const g of groups) {
    const text = joined(g), known = cached(text);
    if (!(known && place(g, known))) todo.push({ text, group: g });
  }

  if (primary.kind === 'server') {
    // The local model can be slow on a CPU. The page doesn't wait for it: Chrome's quick translations are
    // the answer now, and the server's replace them one sentence at a time from the shared queue below.
    await quickDone;
    const finished = refine({ rank, alive, pending: todo, run: async item => {
      const [english] = await primary.translateBatch([item.text]);
      if (!english) { failed.push(...item.group); return; }
      if (place(item.group, english)) translations.set(memo + item.text, english);
      else return item.group.map(e => ({ text: e.read.text, group: [e] })); // lines merged: one by one, next
    } });
    finished.then(backfill).then(() => onComplete([...results.values()])).catch(() => {});
    return [...results.values()];
  }
  const main = translationQueue(primary, (item, english) => {
    if (!english) { failed.push(...item.group); return; }
    if (place(item.group, english)) translations.set(memo + item.text, english);
    else for (const e of item.group) main.push({ text: e.read.text, group: [e] });
  }, { batch: 4 });
  for (const item of todo) main.push(item);
  await main.drain();
  await backfill();
  const final = [...results.values()];
  onComplete(final);
  return final;
}

// ---- the translation server's queue, shared by every page and tab. One sentence at a time, always from
// the batch that is nearest the reader's screen (lowest rank); batches no one can see any more are dropped.
const focus = new Map();    // tabId -> { pageId, keys: image keys on screen, nearest first }
const refineQueue = [];     // { rank(), alive(), pending: [{ text, group }], run(item) -> follow-up items, resolve }
let refining = false;
function refine(batch) {
  return new Promise(resolve => { refineQueue.push({ ...batch, resolve }); pumpRefine(); });
}
async function pumpRefine() {
  if (refining) return;
  refining = true;
  try {
    for (;;) {
      for (let i = refineQueue.length - 1; i >= 0; i--) {
        const b = refineQueue[i];
        if (!b.pending.length || !b.alive()) { refineQueue.splice(i, 1); b.resolve(); }
      }
      if (!refineQueue.length) break;
      const batch = refineQueue.reduce((a, b) => (b.rank() < a.rank() ? b : a));
      const item = batch.pending.shift();
      const more = await batch.run(item).catch(() => null);
      if (more?.length) batch.pending.unshift(...more);
    }
  } finally { refining = false; }
}

// Average brightness of a region decides white-on-black overlays.
function isDark(source, r) {
  const c = new OffscreenCanvas(16, 16), g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(source, r.x, r.y, r.w, r.h, 0, 0, 16, 16);
  const d = g.getImageData(0, 0, 16, 16).data;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
  return sum / 256 < 100;
}

// ---- tiny IndexedDB key/value store for source-image results
let dbPromise;
function idb(op, key, value) {
  dbPromise ??= new Promise((resolve, reject) => {
    const open = indexedDB.open('mtp-results', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('images');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  return dbPromise.then(db => new Promise((resolve, reject) => {
    const store = db.transaction('images', op === 'get' ? 'readonly' : 'readwrite').objectStore('images');
    const r = op === 'get' ? store.get(key) : store.put({ value, at: Date.now() }, key);
    r.onsuccess = () => resolve(op === 'get' ? r.result?.value ?? null : true);
    r.onerror = () => reject(r.error);
  }));
}
