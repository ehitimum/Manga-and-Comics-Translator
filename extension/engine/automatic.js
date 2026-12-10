import { OcrPool } from './ocr.js';
import { readPage } from './read.js';
import { bled, contextAround, groupSentences, splitLines } from './regions.js';
import { LRU, readingOrder } from './geometry.js';
import { chooseTranslators, getTranslator, translationQueue } from '../providers/pageTranslation.js';
import * as accurate from './accurate.js';
import { findTerms, learnTerms } from './terms.js';

export const ENGINE_VERSION = 'e11';
const pool = new OcrPool();
const crops = new LRU(500);            // crop hash -> { text, confidence } (OCR result)
const translations = new LRU(1000);    // Japanese text -> English
const latest = new Map();              // tabId -> latest capture requestId
const sessionTerms = new Map();        // series -> { japanese: english } learned while the engine runs (storage may lag)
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
    // The user removed a series' learned names on the options page: they are learned again from scratch.
    case 'series_terms_forget': sessionTerms.delete(request.series); respond({ ok: true }); return;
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
  const useAccurate = settings.accurateMode && await accurate.isInstalled().catch(() => false);
  // 1. Read every bubble (warm pool, crop cache) and, in Accurate mode, the text the heuristic missed.
  const { entries, extras } = await readPage(source, {
    pool, accurate: useAccurate ? accurate : null, exclude: req.exclude || [], allowEdges, cache: crops, stats, alive, status,
  });
  if (!alive()) return [];
  const glossary = seriesGlossary(settings);
  const { primary, fast } = await chooseTranslators({ ...settings, glossary }, status);
  const results = new Map(); // id -> latest result for this image
  const publish = (entry, english, refined) => {
    const text = (english || '').trim();
    if (!text || text === entry.read.text || !alive()) return;
    const result = { ...entry.box, id: entry.id, text, source: entry.read.text, automatic: true, ...(refined ? { refined: true } : {}) };
    results.set(entry.id, result);
    emit(result);
  };

  // 2. Translate. For the translation server, a sentence that runs across nearby bubbles is sent as one text
  // with a line per bubble, so the model sees the whole sentence and each line comes back to its own bubble.
  const groups = [...(primary.kind === 'server' ? groupSentences(entries) : entries.map(e => [e])), ...extras.map(e => [e])];
  const joined = g => g.map(e => e.read.text).join('\n');
  // Every text of the image in reading order (bubbles, and in Accurate mode the text outside them): the server
  // gets the lines before and after each sentence as context.
  const flow = readingOrder([...entries, ...extras].map(e => ({ ...e.box, entry: e }))).map(b => b.entry);
  const position = new Map(flow.map((e, i) => [e.id, i]));
  const flowText = flow.map(e => e.read.text);
  const contextFor = group => {
    const at = group.map(e => position.get(e.id));
    return contextAround(flowText, Math.min(...at), Math.max(...at));
  };
  let server = primary; // gets the names this page teaches, once they are learned
  let memo = (primary.cacheKey || primary.kind) + ':';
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
    if (!(known && place(g, known))) todo.push({ text, group: g, context: contextFor(g) });
  }

  if (primary.kind === 'server') {
    // The local model can be slow on a CPU. The page doesn't wait for it: Chrome's quick translations are
    // the answer now, and the server's replace them one sentence at a time from the shared queue below.
    await quickDone;
    const groupOf = new Map(groups.flatMap(g => g.map(e => [e.id, g])));
    const fromServer = new Set(), plainDone = new Set(); // entry ids
    const plain = group => ({ text: joined(group), group, context: null, plain: true });
    // A context answer that repeats a nearby bubble's translation took in its neighbour: it is not shown, and the
    // sentence goes again without context. So does the neighbour, if its own answer came from the server with
    // context (either of the two may have been the one that bled). A plain answer is final.
    const bleedRetries = (item, english) => {
      if (item.plain || !item.context) return null;
      const at = item.group.map(e => position.get(e.id)), lo = Math.min(...at), hi = Math.max(...at);
      const near = flow.slice(Math.max(0, lo - 3), hi + 4).filter(e => !item.group.includes(e) && results.has(e.id));
      const hit = near.find(e => bled(english, results.get(e.id).text));
      if (!hit) return null;
      const retry = [item.group];
      const other = groupOf.get(hit.id);
      if (other && fromServer.has(hit.id) && !other.some(e => plainDone.has(e.id))) retry.push(other);
      retry.flat().forEach(e => plainDone.add(e.id));
      return retry.map(plain);
    };
    // Names this page calls with an honorific (シンジー様) are learned for the series before its sentences go.
    const terms = settings.series ? [...new Set(flowText.flatMap(findTerms))] : [];
    const finished = refine({ rank, alive, pending: terms.length ? [{ terms }, ...todo] : todo, run: async item => {
      if (item.terms) {
        const known = { ...sessionTerms.get(settings.series), ...settings.seriesTerms, ...glossary };
        const fresh = item.terms.filter(t => !Object.hasOwn(known, t));
        const learned = fresh.length ? await learnTerms(fresh, flowText, primary.withGlossary({})) : {};
        if (Object.keys(learned).length) {
          sessionTerms.set(settings.series, { ...sessionTerms.get(settings.series), ...learned });
          send({ action: 'series_terms_learned', series: settings.series, terms: learned });
        }
        // With what this page and the pages before it just taught.
        server = primary.withGlossary(seriesGlossary(settings));
        memo = server.cacheKey + ':';
        return;
      }
      if (!item.plain && item.group.some(e => plainDone.has(e.id))) return; // already going again without context
      const [english] = await server.translateBatch([item.text], [item.context]);
      if (!english) { failed.push(...item.group); return; }
      const retry = bleedRetries(item, english);
      if (retry) return retry;
      if (place(item.group, english)) { item.group.forEach(e => fromServer.add(e.id)); translations.set(memo + item.text, english); }
      else return item.group.map(e => ({ text: e.read.text, group: [e], context: contextFor([e]) })); // lines merged: one by one, next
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

// The names sent with a page: the series' learned names (with those learned since its request left the background,
// unless the user has since changed or removed them there), then the user's own list, which wins.
function seriesGlossary(settings) {
  const recent = { ...sessionTerms.get(settings.series) };
  for (const term of Object.keys(settings.seriesTerms || {})) delete recent[term];
  return { ...recent, ...settings.glossary };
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
