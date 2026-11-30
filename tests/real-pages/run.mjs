// Real-page benchmark: runs the extension's page reader on your own manga pages and scores it against
// ground truth you have checked. Run `npm run build` once first. See tests/real-pages/README.md.
//
//   node tests/real-pages/run.mjs                 score every verified page, compare with the last run
//   node tests/real-pages/run.mjs --accurate      the same with Accurate mode (downloads 128 MB once)
//   node tests/real-pages/run.mjs --draft         write draft ground truth for pages that have none
//   node tests/real-pages/run.mjs --annotate      open the annotation tool at http://127.0.0.1:8790/
// Options: --only <text>  pages whose name contains text · --details  every region · --pool <n>  OCR workers
//          --save <label>  also keep this run as results/<label>.json · --compare <label>  compare with it
//          --include-drafts  also score pages whose ground truth is not verified yet
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { chromium } from 'playwright';
import { ROOT, CACHE, tessdata } from '../e2e/tessdata.mjs';
import { scorePage, summarize } from './score.mjs';

const HERE = path.join(ROOT, 'tests/real-pages');
const PAGES = path.join(HERE, 'pages');
const RESULTS = path.join(HERE, 'results');
const PORT = 8790;
const argv = process.argv.slice(2);
const flag = name => argv.includes(name);
const option = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const IMAGE = /\.(png|jpe?g|webp)$/i;

// ------------------------------------------------------------ pages and ground truth
function listPages() {
  fs.mkdirSync(PAGES, { recursive: true });
  const only = option('--only');
  return fs.readdirSync(PAGES).filter(f => IMAGE.test(f) && (!only || f.includes(only))).sort().map(file => {
    const name = file.replace(IMAGE, '');
    const truthFile = path.join(PAGES, name + '.json');
    const truth = fs.existsSync(truthFile) ? JSON.parse(fs.readFileSync(truthFile, 'utf8')) : null;
    return { name, file, truthFile, truth };
  });
}
const saveTruth = (page, truth) => fs.writeFileSync(page.truthFile, JSON.stringify(truth, null, 2) + '\n');

// ------------------------------------------------------------ server
const types = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.wasm': 'application/wasm' };
// Cross-origin isolated, as the extension's engine is, so ONNX Runtime can use threads in Accurate mode.
const isolation = { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'credentialless' };
const routes = { '/ext/': path.join(ROOT, 'extension'), '/cache/': CACHE, '/real/': HERE, '/pages/': PAGES };

function serve(api = async () => false) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = decodeURIComponent(req.url.split('?')[0]);
      if (await api(req, res, url)) return;
      if (url === '/') { res.writeHead(302, { location: '/real/annotate.html' }).end(); return; }
      if (url === '/favicon.ico') { res.writeHead(204).end(); return; }
      const prefix = Object.keys(routes).find(p => url.startsWith(p));
      if (!prefix) return res.writeHead(404).end();
      const file = path.join(routes[prefix], url.slice(prefix.length));
      if (!file.startsWith(routes[prefix])) return res.writeHead(403).end();
      fs.readFile(file, (err, buf) => err ? res.writeHead(404).end()
        : res.writeHead(200, { 'content-type': types[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store', ...isolation }).end(buf));
    } catch (e) { res.writeHead(500).end(String(e?.message || e)); }
  });
  return new Promise(r => server.listen(PORT, '127.0.0.1', () => r(server)));
}

// ------------------------------------------------------------ engine in Chromium
async function openEngine() {
  // A kept profile keeps Accurate mode's models in Cache Storage between runs.
  const ctx = await chromium.launchPersistentContext(path.join(CACHE, 'real-pages-profile'), { channel: 'chromium', headless: true });
  const page = await ctx.newPage();
  page.on('pageerror', e => console.log('[engine page error]', e.message));
  page.on('console', m => { if (m.type() === 'error') console.log('[engine]', m.text()); });
  const pool = option('--pool');
  await page.goto(`http://127.0.0.1:${PORT}/real/bench.html${pool ? '?pool=' + pool : ''}`);
  await page.waitForFunction(() => window.realBenchReady === true);
  const size = await page.evaluate(() => realBench.warm());
  let accurate = false;
  if (flag('--accurate')) {
    console.log('Accurate mode: loading models (the first run downloads about 128 MB)…');
    const r = await page.evaluate(() => realBench.setAccurate(true));
    console.log(`Accurate mode ready${r.isolated ? ' (threads on)' : ''}`);
    accurate = true;
  }
  const run = file => page.evaluate(url => realBench.run(url), `/pages/${encodeURIComponent(file)}`);
  return { run, poolSize: size, accurate, close: () => ctx.close() };
}

// Engine output as draft ground truth: every read region, kind guessed, to be corrected in the annotation tool.
const draftFrom = output => ({
  verified: false, source: '', licence: '', tags: [],
  regions: output.found.map(f => ({ x: f.x, y: f.y, w: f.w, h: f.h, text: f.text, kind: f.from === 'detector' ? 'narration' : 'bubble' })),
});

// ------------------------------------------------------------ report
const pct = (a, b) => (b ? `${Math.round(100 * a / b)}%` : '—');
const signed = (v, digits = 0, unit = '') => (v > 0 ? '+' : v < 0 ? '−' : '±') + Math.abs(v).toFixed(digits) + unit;
function table(rows) {
  const widths = rows[0].map((_, c) => Math.max(...rows.map(r => String(r[c]).length)));
  return rows.map(r => r.map((v, c) => c ? String(v).padStart(widths[c]) : String(v).padEnd(widths[c])).join('  ')).join('\n');
}
function report(run, previous) {
  const head = ['page', 'regions', 'detected', 'read ≥0.8', 'similarity', 'CER', 'false +', 'ms'];
  const line = (name, s, ms) => [name, s.regions, `${s.detected} (${pct(s.detected, s.regions)})`, `${s.read} (${pct(s.read, s.regions)})`,
    s.similarity.toFixed(2), s.cer.toFixed(2), s.falsePositives, Math.round(ms)];
  const rows = [head, ...run.pages.map(p => line(p.name, { ...p.score }, p.timings.total)), line('ALL', run.summary, run.summary.ms)];
  console.log('\n' + table(rows));
  const kinds = Object.entries(run.summary.byKind).map(([k, v]) => `${k} ${v.read}/${v.regions} read, ${v.detected} detected`).join(' · ');
  if (kinds) console.log(`by kind: ${kinds}`);
  const tagged = {};
  for (const p of run.pages) for (const t of p.tags || []) (tagged[t] ??= []).push(p);
  const tagLines = Object.entries(tagged).map(([t, ps]) => { const s = summarize(ps); return `${t} ${s.read}/${s.regions} (${s.similarity.toFixed(2)})`; });
  if (tagLines.length) console.log(`by tag: ${tagLines.join(' · ')}`);
  const stages = ['decode', 'detect', 'crop', 'ocr', 'accurate'].map(k => [k, run.pages.reduce((s, p) => s + (p.timings[k] || 0), 0)]).filter(([, v]) => v);
  console.log(`time: ${stages.map(([k, v]) => `${k} ${Math.round(v)} ms`).join(', ')} · ${run.settings.poolSize} OCR worker(s) per orientation`);

  if (flag('--details')) {
    for (const p of run.pages) {
      console.log(`\n${p.name}`);
      for (const l of p.score.lines) console.log(`  ${l.similarity.toFixed(2)} ${l.detected ? ' ' : '✗'} ${l.kind.padEnd(9)} ${l.truth}  →  ${l.got || '(nothing)'}`);
      for (const t of p.score.extra) console.log(`  false +  ${t}`);
    }
  }

  if (!previous) return;
  const a = previous.summary, b = run.summary;
  console.log(`\nversus ${previous.label || 'the previous run'} (${previous.at.slice(0, 16).replace('T', ' ')}, ${previous.commit}${previous.settings.accurate ? ', Accurate mode' : ''}):`);
  console.log(`  read ${signed(b.read - a.read)} · detected ${signed(b.detected - a.detected)} · similarity ${signed(b.similarity - a.similarity, 3)} · CER ${signed(b.cer - a.cer, 3)} · false + ${signed(b.falsePositives - a.falsePositives)} · time ${signed(b.ms - a.ms, 0, ' ms')}`);
  for (const p of run.pages) {
    const q = previous.pages.find(x => x.name === p.name);
    if (!q) { console.log(`  ${p.name}: new page`); continue; }
    const d = p.score.read - q.score.read, ds = p.score.similarity - q.score.similarity;
    if (d || Math.abs(ds) >= 0.005) console.log(`  ${p.name}: read ${signed(d)}, similarity ${signed(ds, 3)}`);
  }
}

function commit() {
  try {
    const head = execSync('git rev-parse --short HEAD', { cwd: ROOT }).toString().trim();
    const dirty = execSync('git status --porcelain -- extension/engine', { cwd: ROOT }).toString().trim();
    return head + (dirty ? '+changes' : '');
  } catch { return 'unknown'; }
}

// ------------------------------------------------------------ benchmark
async function benchmark() {
  const pages = listPages();
  if (!pages.length) { console.log(`No page images in ${path.relative(ROOT, PAGES)}. See tests/real-pages/README.md.`); return; }
  const engine = await openEngine();
  try {
    if (flag('--draft')) {
      for (const p of pages.filter(p => !p.truth)) {
        saveTruth(p, draftFrom(await engine.run(p.file)));
        console.log(`draft written: ${path.relative(ROOT, p.truthFile)}`);
      }
      console.log('Check and correct the drafts with --annotate, then mark them verified.');
      return;
    }
    const usable = pages.filter(p => p.truth && (p.truth.verified !== false || flag('--include-drafts')));
    const skipped = pages.length - usable.length;
    if (skipped) console.log(`${skipped} page(s) skipped: no ground truth, or not verified yet (--draft, --annotate, --include-drafts).`);
    if (!usable.length) return;
    const results = [];
    for (const p of usable) {
      const output = await engine.run(p.file);
      results.push({ name: p.name, tags: p.truth.tags || [], verified: p.truth.verified !== false, timings: output.timings, stats: output.stats,
        size: [output.width, output.height], score: scorePage(p.truth, output), output: { candidates: output.candidates, found: output.found } });
      process.stdout.write('.');
    }
    const run = {
      at: new Date().toISOString(), label: option('--save') || '', commit: commit(),
      settings: { accurate: engine.accurate, poolSize: engine.poolSize, cpus: os.cpus().length, cpu: os.cpus()[0]?.model?.trim() },
      summary: summarize(results), pages: results,
    };
    fs.mkdirSync(RESULTS, { recursive: true });
    const latestFile = path.join(RESULTS, `latest${engine.accurate ? '-accurate' : ''}.json`);
    const compareTo = option('--compare') ? path.join(RESULTS, option('--compare') + '.json') : latestFile;
    const previous = fs.existsSync(compareTo) ? JSON.parse(fs.readFileSync(compareTo, 'utf8')) : null;
    report(run, previous);
    fs.writeFileSync(latestFile, JSON.stringify(run, null, 2));
    if (option('--save')) fs.writeFileSync(path.join(RESULTS, option('--save') + '.json'), JSON.stringify(run, null, 2));
  } finally { await engine.close(); }
}

// ------------------------------------------------------------ annotation tool
async function annotate() {
  let engine = null;
  const json = (res, value, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  const body = req => new Promise((resolve, reject) => { let s = ''; req.setEncoding('utf8'); req.on('data', c => { s += c; }); req.on('end', () => resolve(s)); req.on('error', reject); });
  const latest = () => {
    const f = path.join(RESULTS, 'latest.json');
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  };
  const server = await serve(async (req, res, url) => {
    if (url === '/api/pages') {
      const last = latest();
      json(res, listPages().map(p => ({ name: p.name, file: p.file, truth: p.truth, last: last?.pages.find(x => x.name === p.name)?.output || null })));
      return true;
    }
    const m = url.match(/^\/api\/(truth|draft)\/(.+)$/);
    if (!m) return false;
    const page = listPages().find(p => p.name === m[2]);
    if (!page) { json(res, { error: 'no such page' }, 404); return true; }
    if (m[1] === 'truth' && req.method === 'POST') {
      const truth = JSON.parse(await body(req));
      if (!Array.isArray(truth.regions)) throw Error('regions missing');
      saveTruth(page, truth);
      json(res, { ok: true });
      return true;
    }
    if (m[1] === 'draft') {
      engine ??= await openEngine();
      json(res, draftFrom(await engine.run(page.file)));
      return true;
    }
    return false;
  });
  console.log(`Annotation tool: http://127.0.0.1:${PORT}/  (pages from ${path.relative(ROOT, PAGES)}; Ctrl+C to stop)`);
  process.on('SIGINT', async () => { await engine?.close().catch(() => {}); server.close(); process.exit(0); });
}

// ------------------------------------------------------------ main
await tessdata();
if (flag('--annotate')) await annotate();
else {
  const server = await serve();
  try { await benchmark(); } finally { server.close(); }
}
