import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const ctx = vm.createContext({});
vm.runInContext(readFileSync(new URL('../extension/render/fit.js', import.meta.url), 'utf8'), ctx);
const R = ctx.MTPRender;

test('renderer font search matches the engine helper', async () => {
  const { fitFontSize } = await import('../extension/engine/geometry.js');
  for (const limit of [9, 13, 20, 28, 40]) assert.equal(R.fitFontSize(s => s <= limit), fitFontSize(s => s <= limit));
});

test('only very tall, thin boxes get vertical English', () => {
  assert.equal(R.isVerticalBox({ w: 43, h: 460 }), true);   // side note down the page edge
  assert.equal(R.isVerticalBox({ w: 66, h: 180 }), false);  // ordinary narrow vertical bubble
  assert.equal(R.isVerticalBox({ w: 100, h: 210 }), false);
  const doc = { createElement: () => ({}) };
  assert.match(R.createOverlay({ w: 43, h: 460, text: 'x', automatic: true }, doc).className, /mtp-vertical/);
  assert.doesNotMatch(R.createOverlay({ w: 120, h: 200, text: 'x', automatic: true }, doc).className, /mtp-vertical/);
});

test('fitText picks the largest size that fits a fake element', () => {
  const el = {
    clientHeight: 60, clientWidth: 100, style: {}, classList: { toggle() {} },
    get scrollHeight() { return parseInt(this.style.fontSize) * 3; }, get scrollWidth() { return 100; },
  };
  assert.equal(R.fitText(el), 20);
});

test('an overlay with an outline is clipped to it; without one it is drawn as before', () => {
  const doc = { createElement: () => ({ style: {}, dataset: {} }) };
  const item = { w: 200, h: 140, text: 'x', automatic: true, shape: 'ellipse', outline: [[0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]], inner: { x: 0.15, y: 0.15, w: 0.7, h: 0.7 } };
  const el = R.createOverlay(item, doc);
  assert.equal(el.style.clipPath, 'polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)');
  assert.match(el.className, /mtp-shaped/);
  assert.doesNotMatch(el.className, /mtp-ellipse/);
  assert.equal(el.dataset.inner, '0.15,0.15,0.7,0.7');
  assert.match(R.createOverlay({ ...item, dark: true }, doc).className, /mtp-dark/);
  assert.match(R.createOverlay({ ...item, w: 40, h: 400 }, doc).className, /mtp-vertical/);
  // Results cached before outlines existed.
  const old = R.createOverlay({ w: 200, h: 140, text: 'x', automatic: true, shape: 'ellipse' }, doc);
  assert.match(old.className, /mtp-ellipse/);
  assert.equal(old.style.clipPath, undefined);
  // A damaged stored outline is drawn as the plain shape, never an error or a broken clip.
  for (const outline of [[null, null, null], [[0, 0], [1, 0], [1]], 'x']) {
    const bad = R.createOverlay({ ...item, outline }, doc);
    assert.match(bad.className, /mtp-ellipse/);
    assert.equal(bad.style.clipPath, undefined);
  }
});

test('the text is padded to the inner rectangle, never less than a plain box', () => {
  const el = (inner, cls = []) => ({ style: {}, dataset: inner ? { inner } : {}, classList: { contains: c => cls.includes(c) } });
  const a = el('0.1,0.2,0.8,0.6');
  R.layout(a, 0, 0, 200, 100);
  assert.equal(a.style.padding, '20px 20px 20px 20px');
  const b = el('0,0,1,1');
  R.layout(b, 0, 0, 200, 100);
  assert.equal(b.style.padding, '4px 6px 4px 6px');
  const c = el(undefined, ['mtp-ellipse']);
  R.layout(c, 0, 0, 200, 100);
  assert.equal(c.style.padding, '15px 26px');
});
