// Pinned Tesseract models for the test runners, downloaded once to tests/.cache and checked against the
// SHA-256 in extension/reader/models.js.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const CACHE = path.join(ROOT, 'tests/.cache');

export async function tessdata() {
  const src = fs.readFileSync(path.join(ROOT, 'extension/reader/models.js'), 'utf8');
  const rev = src.match(/modelRevision = '([0-9a-f]+)'/)[1];
  fs.mkdirSync(CACHE, { recursive: true });
  for (const [, code, sha] of src.matchAll(/(jpn(?:_vert)?): \{ bytes: \d+, sha256: '([0-9a-f]+)'/g)) {
    const file = path.join(CACHE, `${code}.traineddata`);
    if (!fs.existsSync(file)) {
      const res = await fetch(`https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/${rev}/${code}.traineddata`);
      fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    }
    const got = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (got !== sha) { fs.rmSync(file); throw Error(`${code}.traineddata checksum mismatch`); }
  }
}
