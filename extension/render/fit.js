// Shared overlay rendering for the content script and the snapshot view (classic script, no imports).
(() => {
  if (globalThis.MTPRender) return;

  // Largest size in [min, max] for which fits(size) holds (fits must be monotonic). Mirrors engine/geometry.js.
  function fitFontSize(fits, min = 9, max = 28) {
    let lo = min, hi = max, best = min;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (fits(mid)) { best = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return best;
  }

  // Fit an overlay's text to its box. Needs the element laid out (in the document). Lines wrap only between
  // words, so a word too long for the box overflows and the font shrinks until it fits; only when even the
  // smallest size overflows may words break (mtp-tight).
  function fitText(el, { min = 9, max = 28 } = {}) {
    const vertical = el.classList.contains?.('mtp-vertical');
    const limit = Math.max(min, Math.min(max, Math.floor((vertical ? el.clientWidth : el.clientHeight) * 0.6)));
    el.classList.remove?.('mtp-tight');
    const fits = size => {
      el.style.fontSize = size + 'px';
      return el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1;
    };
    const size = fitFontSize(fits, min, limit);
    el.style.fontSize = size + 'px';
    el.classList.toggle('mtp-tight', !fits(size));
    el.style.fontSize = size + 'px';
    return size;
  }

  // Size an overlay and fit its text. Padding is set in px from the box itself: CSS percentages would
  // resolve against the full-viewport layer and blow the box up.
  // With the bubble's real shape known (data-inner: the largest rectangle inside it, as fractions of the box),
  // the text is kept to that rectangle, and never closer to the edge than in a plain box.
  function layout(el, left, top, width, height) {
    const ellipse = el.classList.contains('mtp-ellipse');
    const px = ellipse ? width * 0.13 : Math.min(6, width * 0.06), py = ellipse ? height * 0.15 : Math.min(4, height * 0.06);
    const inner = (el.dataset?.inner || '').split(',').map(Number);
    let padding = `${py}px ${px}px`;
    if (inner.length === 4 && inner.every(Number.isFinite)) {
      const [x, y, w, h] = inner, side = (v, min) => Math.max(min, Math.round(v * 10) / 10);
      padding = `${side(y * height, py)}px ${side((1 - x - w) * width, px)}px ${side((1 - y - h) * height, py)}px ${side(x * width, px)}px`;
    }
    Object.assign(el.style, { left: left + 'px', top: top + 'px', width: width + 'px', height: height + 'px', padding });
  }

  // A box at least this many times taller than wide (a vertical side note) gets its English set top to
  // bottom: horizontal English cannot fit a column a few characters wide at a readable size.
  const VERTICAL_RATIO = 4;
  const isVerticalBox = item => item.w > 0 && item.h >= item.w * VERTICAL_RATIO;

  // An overlay with the bubble's outline (points as fractions of its box) is clipped to that shape, so it covers
  // the whole bubble, nothing outside it, and never a neighbouring bubble. Without one (Accurate mode's boxes,
  // results cached before outlines existed) it is a rounded box as before.
  function createOverlay(item, doc = document) {
    const el = doc.createElement('div');
    const outline = Array.isArray(item.outline) ? item.outline.filter(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)) : [];
    const shaped = outline.length >= 3;
    el.className = 'mtp-o ' + (shaped ? 'mtp-shaped' : item.shape === 'ellipse' ? 'mtp-ellipse' : 'mtp-rect') + (item.dark ? ' mtp-dark' : '') +
      (item.automatic ? '' : ' mtp-provider') + (isVerticalBox(item) ? ' mtp-vertical' : '');
    if (shaped) el.style.clipPath = `polygon(${outline.map(([x, y]) => `${+(x * 100).toFixed(1)}% ${+(y * 100).toFixed(1)}%`).join(', ')})`;
    const r = item.inner;
    if (r && [r.x, r.y, r.w, r.h].every(Number.isFinite)) el.dataset.inner = [r.x, r.y, r.w, r.h].join(',');
    el.lang = 'en';
    el.textContent = item.text;
    el.title = item.source ? `${item.text}\n\n${item.source}` : item.text;
    return el;
  }

  const CSS = `
    .mtp-o { position:absolute; box-sizing:border-box; display:flex; align-items:center; justify-content:center;
      text-align:center; margin:0; overflow:hidden; pointer-events:none; background:#fff; color:#111;
      font:700 14px/1.12 "Comic Neue","Wild Words","Comic Sans MS","Segoe UI",system-ui,sans-serif;
      text-wrap:balance; hyphens:manual; overflow-wrap:normal; word-break:normal; writing-mode:horizontal-tb;
      letter-spacing:0; text-transform:none; text-shadow:none; }
    .mtp-ellipse { border-radius:50%; }
    .mtp-rect { border-radius:3px; }
    .mtp-shaped { border-radius:0; }
    .mtp-dark { background:#0b0b0b; color:#fff; }
    .mtp-provider { border:1.5px solid rgba(0,0,0,.55); }
    .mtp-vertical { writing-mode:vertical-rl; text-orientation:mixed; }
    .mtp-tight { overflow-wrap:anywhere; }
  `;

  globalThis.MTPRender = { CSS, fitFontSize, fitText, createOverlay, layout, isVerticalBox };
})();
