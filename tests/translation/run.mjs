// Translation checks against the local translation server (server/translator), the way the extension sends
// pages: each text in reading order, with up to three lines before and after it as context, and the same
// guard against an answer that copies a neighbour (extension/engine/regions.js).
//
//   node tests/translation/run.mjs                 cases.json, plus cases.local.json if present
//   options: --plain  no context · --no-guard  context without the copy guard · --only <text>  cases whose id
//            contains text · --server <url>  (default http://127.0.0.1:8687) · --save <label>  keep the run as
//            results/<label>.json
//
// A case: { id, licence?, page: [Japanese texts in reading order], checks: { "<index>": { mustInclude?, mustNot? } } }
// Each mustInclude / mustNot entry is a case-insensitive substring; "a|b" means either.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bled, contextAround } from '../../extension/engine/regions.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = name => argv.includes(name);
const option = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const server = option('--server') || 'http://127.0.0.1:8687';
const mode = flag('--plain') ? 'plain' : flag('--no-guard') ? 'context' : 'guarded';

const load = f => (existsSync(join(HERE, f)) ? JSON.parse(readFileSync(join(HERE, f), 'utf8')) : []);
const cases = [...load('cases.json'), ...load('cases.local.json')].filter(c => !option('--only') || c.id.includes(option('--only')));

let calls = 0;
async function translate(text, context) {
  calls++;
  const r = await fetch(`${server}/translate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(180000),
    body: JSON.stringify({ items: [{ id: '0', text, ...(context ? { context } : {}) }], glossary: {} }),
  });
  const hit = (await r.json()).results?.[0];
  return hit?.ok ? hit.text : '';
}

// One page, bubble by bubble as the extension's server queue does it. Returns the English shown per text.
export async function translatePage(page, mode) {
  const shown = [], fromServer = new Set(), plainDone = new Set();
  const queue = page.map((_, i) => ({ i, plain: mode === 'plain' }));
  while (queue.length) {
    const item = queue.shift();
    if (!item.plain && plainDone.has(item.i)) continue;
    const english = await translate(page[item.i], item.plain ? null : contextAround(page, item.i));
    if (mode === 'guarded' && !item.plain) {
      const hit = page.map((_, j) => j).find(j => j !== item.i && Math.abs(j - item.i) <= 3 && shown[j] && bled(english, shown[j]));
      if (hit !== undefined) {
        const retry = [item.i, ...(fromServer.has(hit) && !plainDone.has(hit) ? [hit] : [])];
        retry.forEach(j => plainDone.add(j));
        queue.unshift(...retry.map(i => ({ i, plain: true })));
        continue;
      }
    }
    shown[item.i] = english;
    fromServer.add(item.i);
  }
  return shown;
}

const matches = (text, entry) => entry.split('|').some(alt => text.toLowerCase().includes(alt.toLowerCase()));

const health = await fetch(`${server}/health`).then(r => r.json()).catch(() => null);
if (!health?.ready) { console.error(`No translation server ready at ${server} (start server/translator first).`); process.exit(2); }
console.log(`${health.model} · ${mode} · ${cases.length} case(s)\n`);
let passed = 0, total = 0;
const report = [];
for (const c of cases) {
  calls = 0;
  const started = Date.now();
  const shown = await translatePage(c.page, mode);
  console.log(`${c.id}  (${calls} calls, ${((Date.now() - started) / 1000).toFixed(1)} s)`);
  const results = [];
  c.page.forEach((ja, i) => {
    const check = c.checks?.[i] || {};
    const fails = [...(check.mustInclude || []).filter(e => !matches(shown[i], e)).map(e => `missing "${e}"`),
      ...(check.mustNot || []).filter(e => matches(shown[i], e)).map(e => `has "${e}"`)];
    const checked = !!(check.mustInclude || check.mustNot);
    if (checked) { total++; if (!fails.length) passed++; }
    console.log(`  ${checked ? (fails.length ? '✗' : '✓') : ' '} ${ja}\n      ${shown[i]}${fails.length ? `\n      ${fails.join(', ')}` : ''}`);
    results.push({ ja, en: shown[i], fails });
  });
  report.push({ id: c.id, calls, results });
}
console.log(`\nchecks ${passed}/${total}`);
if (option('--save')) {
  mkdirSync(join(HERE, 'results'), { recursive: true });
  writeFileSync(join(HERE, 'results', option('--save') + '.json'), JSON.stringify({ at: new Date().toISOString(), model: health.model, mode, passed, total, report }, null, 2));
}
