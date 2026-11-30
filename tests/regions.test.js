import test from 'node:test';
import assert from 'node:assert/strict';
import { extractRegions, bubbleText, removeOverlaps } from '../extension/engine/regions.js';

const para = (text, confidence, x0 = 0) => ({ text, confidence, bbox: { x0, y0: 0, x1: x0 + 20, y1: 40 } });
const data = (...paragraphs) => ({ blocks: [{ paragraphs }] });

test('single-character bubbles are kept only when confident', () => {
  assert.equal(extractRegions(data(para('え？', 90)), 55).length, 1);
  assert.equal(extractRegions(data(para('え？', 60)), 55).length, 0);
  assert.equal(extractRegions(data(para('えっ', 60)), 55).length, 1);
  assert.equal(extractRegions(data(para('OK!', 99)), 55).length, 0);
  assert.equal(extractRegions(data(para('ありがとう', 40)), 55).length, 0);
});

test('bubble text joins vertical columns right to left', () => {
  const r = bubbleText([{ x: 0, y: 0, text: 'いるの', confidence: 80 }, { x: 40, y: 0, text: 'どうして', confidence: 90 }], true);
  assert.equal(r.text, 'どうしているの');
  assert.ok(r.confidence > 80 && r.confidence < 90);
  assert.equal(bubbleText([], true), null);
  assert.equal(bubbleText([{ x: 0, y: 30, text: 'b', confidence: 1 }, { x: 50, y: 0, text: 'a', confidence: 1 }], false).text, 'ab');
});

test('overlapping regions keep the most confident', () => {
  const kept = removeOverlaps([{ x: 0, y: 0, w: 10, h: 10, confidence: 50 }, { x: 1, y: 1, w: 10, h: 10, confidence: 90 }]);
  assert.deepEqual(kept.map(k => k.confidence), [90]);
});

import { continues, groupSentences, splitLines, parseGlossary } from '../extension/engine/regions.js';

test('sentence continuation across bubbles', () => {
  assert.equal(continues('お兄ちゃんのせいで'), true);
  assert.equal(continues('私の人生は始まっちゃったの、'), true);
  assert.equal(continues('一緒ならどんな人生になったっていいもん！'), false);
  assert.equal(continues('呆れちゃうよねぇ。'), false);
  assert.equal(continues('早く逃げろ'), false);
  assert.equal(continues('行くけど'), true);
  for (const own of ['ちょっと', 'いや', '私も', 'ほら', 'だけ', '']) assert.equal(continues(own), false, own);
});

test('nearby continuing bubbles are grouped, far ones and finished sentences are not', () => {
  const e = (text, x, y) => ({ read: { text }, box: { x, y, w: 100, h: 200 } });
  const page = [e('お兄ちゃんのせいで', 900, 0), e('私の人生は始まっちゃったの、', 780, 0), e('一緒ならどんな人生になったっていいもん！', 650, 50),
    e('呆れちゃうよねぇ。', 100, 600), e('それで', 900, 900), e('遠い', 0, 2000)];
  assert.deepEqual(groupSentences(page).map(g => g.length), [3, 1, 1, 1]);
});

test('a sentence comes back one line per bubble, or not at all', () => {
  assert.deepEqual(splitLines('Because of my older brother,\nMy life began, and\nany life is fine!', 3),
    ['Because of my older brother,', 'My life began, and', 'any life is fine!']);
  assert.deepEqual(splitLines('Because of my brother,\n\nmy life began.', 2), ['Because of my brother,', 'my life began.']);
  assert.deepEqual(splitLines('\nWait!', 2), ['', 'Wait!']); // the server could not translate bubble 1
  assert.equal(splitLines("You're really an idiot.", 2), null); // merged: translate the bubbles one by one
  assert.equal(splitLines('a\nb\nc', 2), null);
  assert.equal(splitLines(null, 2), null);
});

test('glossary lines become a name map', () => {
  assert.deepEqual(parseGlossary('タケル = Takeru\r\n# comment\nユイ=Yui\nbroken line\n = nothing\nお兄ちゃん = big bro'), { タケル: 'Takeru', ユイ: 'Yui', お兄ちゃん: 'big bro' });
  assert.deepEqual(parseGlossary(undefined), {});
});
