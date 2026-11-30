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
