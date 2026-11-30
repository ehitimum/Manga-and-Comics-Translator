// Runs the extension's own page reader (extension/engine/read.js) on one image at a time.
import { OcrPool } from '/ext/engine/ocr.js';
import { readPage } from '/ext/engine/read.js';

const params = new URLSearchParams(location.search);
const pool = new OcrPool({
  paths: { workerPath: '/ext/reader/vendor/worker.min.js', corePath: '/ext/reader/vendor', langPath: '/cache' },
  install: async () => {},
  ...(params.get('pool') ? { size: Number(params.get('pool')) } : {}),
});
let accurate = null;

async function setAccurate(on, log = () => {}) {
  if (!on) { accurate = null; return { ok: true }; }
  const module = await import('/ext/engine/accurate.js');
  if (!(await module.isInstalled())) await module.install(log);
  await module.warm();
  accurate = module;
  return { ok: true, isolated: globalThis.crossOriginIsolated };
}

async function run(url, { allowEdges = false } = {}) {
  const start = performance.now();
  const source = await createImageBitmap(await (await fetch(url)).blob());
  const timings = { decode: performance.now() - start }, stats = {};
  try {
    const { candidates, entries, extras } = await readPage(source, { pool, accurate, allowEdges, stats, timings });
    timings.total = performance.now() - start;
    const box = b => ({ x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) });
    return {
      width: source.width, height: source.height, timings, stats,
      candidates: candidates.map(box),
      found: [
        ...entries.map(e => ({ ...box(e.box), text: e.read.text, confidence: Math.round(e.read.confidence), from: 'bubble' })),
        ...extras.map(e => ({ ...box(e.box), text: e.read.text, confidence: Math.round(e.read.confidence), from: 'detector' })),
      ],
    };
  } finally { source.close(); }
}

window.realBench = { warm: () => pool.warm().then(() => pool.size), setAccurate, run, close: () => pool.close() };
window.realBenchReady = true;
