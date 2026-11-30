import test from 'node:test';
import assert from 'node:assert/strict';
import { norm, similarity, overlap, bestRegion, scorePage, summarize } from './real-pages/score.mjs';

test('text is compared without punctuation, spaces or width differences', () => {
  assert.equal(norm('え、 本当！？…'), 'え本当');
  assert.equal(similarity('ありがとう！', 'ありがとう'), 1);
  assert.equal(similarity('ありがとう', ''), 0);
  assert.equal(similarity('ありがとう', 'ありかとう'), 0.8);
});

test('a box belongs to a region it lies in or mostly covers', () => {
  const bubble = { x: 0, y: 0, w: 100, h: 100 };
  assert.equal(overlap({ x: 20, y: 20, w: 40, h: 40 }, bubble), 1);           // text box inside the bubble
  assert.equal(overlap({ x: -10, y: -10, w: 120, h: 120 }, bubble), 1);       // box drawn around the bubble
  assert.equal(bestRegion({ x: 90, y: 90, w: 100, h: 100 }, [bubble]), -1);   // barely touching
  assert.equal(bestRegion({ x: 210, y: 0, w: 50, h: 50 }, [bubble, { x: 200, y: 0, w: 100, h: 100 }]), 1);
});

test('a page is scored per region: missed text counts in full, sound effects are not scored', () => {
  const truth = { regions: [
    { x: 0, y: 0, w: 100, h: 100, text: 'ありがとう', kind: 'bubble' },
    { x: 200, y: 0, w: 100, h: 100, text: '待って', kind: 'bubble' },
    { x: 0, y: 200, w: 100, h: 50, text: 'その頃', kind: 'narration' },
    { x: 200, y: 200, w: 80, h: 80, text: 'ドン', kind: 'sfx' },
  ] };
  const output = {
    candidates: [{ x: 2, y: 2, w: 96, h: 96 }, { x: 202, y: 2, w: 96, h: 96 }],
    found: [
      { x: 2, y: 2, w: 96, h: 96, text: 'ありがとう!', from: 'bubble' },
      { x: 202, y: 2, w: 96, h: 96, text: '持って', from: 'bubble' },
      { x: 210, y: 210, w: 60, h: 60, text: 'ドン', from: 'bubble' },       // sfx read: not an error
      { x: 500, y: 500, w: 40, h: 40, text: '三', from: 'bubble' },         // nothing there: false positive
    ],
  };
  const s = scorePage(truth, output);
  assert.equal(s.regions, 3);
  assert.equal(s.detected, 2);
  assert.equal(s.read, 1);
  assert.equal(s.falsePositives, 1);
  assert.deepEqual(s.extra, ['三']);
  assert.equal(s.cer, (0 + 1 + 3) / (5 + 3 + 3));
  assert.deepEqual(s.byKind, { bubble: { regions: 2, detected: 2, read: 1 }, narration: { regions: 1, detected: 0, read: 0 } });
  const all = summarize([{ score: s, timings: { total: 100 } }, { score: s, timings: { total: 50 } }]);
  assert.equal(all.regions, 6);
  assert.equal(all.falsePositives, 2);
  assert.equal(all.ms, 150);
});

test('text split over several detections of one bubble is joined in order', () => {
  const truth = { regions: [{ x: 0, y: 0, w: 100, h: 200, text: 'お兄ちゃんのせいで', kind: 'bubble' }] };
  const found = [{ x: 0, y: 0, w: 100, h: 90, text: 'お兄ちゃん', from: 'bubble' }, { x: 0, y: 100, w: 100, h: 90, text: 'のせいで', from: 'bubble' }];
  assert.equal(scorePage(truth, { candidates: found, found }).read, 1);
});
