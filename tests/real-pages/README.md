# Real-page benchmark

Scores the extension's bubble detection and Japanese text reading on real manga pages, against text you have checked. It runs the same code the extension runs (`extension/engine/read.js`): heuristic bubble detection, masked crops and Tesseract, plus the learned detector and manga-ocr with `--accurate`.

Pages and results stay on your machine: `pages/` and `results/` are git-ignored, because most manga pages are copyrighted. Only use pages you are allowed to use.

## 1. Add pages

Put page images (PNG, JPEG or WebP, at the resolution the reader site serves them) in `tests/real-pages/pages/`. A good set has 10–20 pages and covers what you read:

| Tag | What |
| --- | --- |
| `vertical` | Ordinary vertical manga |
| `furigana` | Small reading aids beside the text |
| `grey-bubbles` | Grey, tinted or textured bubbles |
| `narration` | Boxed captions and text outside bubbles |
| `stylised` | Hand-lettered or decorative text |
| `webtoon` / `tall-strip` | Long vertical strips, often horizontal text in colour |
| `low-res` / `jpeg` | Small or heavily compressed scans |

## 2. Make the ground truth

```
npm run build
node tests/real-pages/run.mjs --draft       # the engine's reads as a starting point (pages/<name>.json)
node tests/real-pages/run.mjs --annotate    # then open http://127.0.0.1:8790/
```

In the annotation tool, for each page:

- **Box every text region.** Drag on the page to add a box; drag a box to move it, its corner to resize it. Box the whole bubble; outside bubbles, box the whole text block.
- **Type its text exactly as printed.** Spaces, line breaks, punctuation and full-width or half-width forms are ignored when scoring. Leave out furigana.
- **Set its kind:** speech bubble, narration box, text on the art, or sound effect. Sound effects and regions marked *Ignore* are not scored, and reading them is not counted as an error.
- Add tags, the source and the licence or permission, tick **Verified**, and save.

**Add engine reads** boxes whatever the engine reads that you have not boxed yet. Check every one of those texts: an unchecked engine read is scored against itself.

Only verified pages are scored (`--include-drafts` to score drafts too).

## 3. Run it

```
npm run bench:real                          # or: node tests/real-pages/run.mjs
node tests/real-pages/run.mjs --details     # every region: true text → what the engine read
node tests/real-pages/run.mjs --accurate    # Accurate mode (downloads 128 MB once, kept in tests/.cache)
```

| Column | Meaning |
| --- | --- |
| regions | Scored text regions on the page |
| detected | Regions the detector found (whether or not the text was read) |
| read ≥0.8 | Regions whose text matches at least 80% |
| similarity | Mean text similarity over all regions; a missed region counts as 0 |
| CER | Character error rate: edits needed per character of the true text |
| false + | Text read where there is none |
| ms | Time to read the page (decode, detect, crop, OCR) |

**Detected but not read** means OCR is the problem. **Not detected** means detection is. The annotation tool shows the last run as dashed boxes (grey: detected candidates; red: text read), which shows where it went wrong.

Each run is saved as `results/latest.json` (`latest-accurate.json` with `--accurate`) and compared with the one before, so after a change to the engine you see what it gained or lost, page by page. `--save <label>` keeps a run as `results/<label>.json`; `--compare <label>` compares with it.

Other options: `--only <text>` runs pages whose name contains the text; `--pool <n>` sets the number of OCR workers per orientation.
