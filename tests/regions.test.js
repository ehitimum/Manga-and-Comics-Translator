import test from 'node:test';
import assert from 'node:assert/strict';
import { extractRegions, bubbleText, removeOverlaps, cleanLine, cleanText } from '../extension/engine/regions.js';

const para = (text, confidence, x0 = 0) => ({ text, confidence, bbox: { x0, y0: 0, x1: x0 + 20, y1: 40 } });
const data = (...paragraphs) => ({ blocks: [{ paragraphs }] });

test('single-character bubbles are kept only when confident', () => {
  assert.equal(extractRegions(data(para('え？', 90)), 55).length, 1);
  assert.equal(extractRegions(data(para('え？', 60)), 55).length, 0);
  assert.equal(extractRegions(data(para('えっ', 60)), 55).length, 1);
  assert.equal(extractRegions(data(para('OK!', 99)), 55).length, 0);
  assert.equal(extractRegions(data(para('ありがとう', 40)), 55).length, 0);
});

test('vertical punctuation misreads and debris are cleaned up', () => {
  assert.equal(cleanLine('お前は医者だ:::'), 'お前は医者だ……');
  assert.equal(cleanLine('、このまま田舎に'), 'このまま田舎に');
  assert.equal(cleanLine('じゃあ僕の<|\\'), 'じゃあ僕の');
  assert.equal(cleanLine('見たくねーよお(~{'), '見たくねーよお〜');
  assert.equal(cleanLine('だまって輸血-'), 'だまって輸血');
  assert.equal(cleanText(['日本の医療を背負っていくのは君達ですリ']), '日本の医療を背負っていくのは君達です!!');
  assert.equal(cleanText(['牛田さん川']), '牛田さん!!');
  assert.equal(cleanText(['大丈夫だよリ=']), '大丈夫だよ!!');
  assert.equal(cleanText(['何の関係がある', '2?']), '何の関係がある?');
  assert.equal(cleanText(['殺人だと9']), '殺人だと?');
  assert.equal(cleanText(['医者でしょう3.']), '医者でしょう?');
  assert.equal(cleanText(['いけないんですか……9']), 'いけないんですか……?');
  assert.equal(cleanLine('ではないい:…………'), 'ではないい……');
  assert.equal(cleanText(['帰りてエエエ', '!', 'TH']), '帰りてエエエ!');
  // Real text is left alone: katakana words ending in リ, numbers inside a sentence, Latin in a sentence.
  assert.equal(cleanText(['ゴリゴリ']), 'ゴリゴリ');
  assert.equal(cleanText(['一晩で8万ももらえる']), '一晩で8万ももらえる');
  assert.equal(cleanText(['24時間以上']), '24時間以上');
  assert.equal(cleanText(['CTを撮れ']), 'CTを撮れ');
});

const line = (text, x0, y0, w, h) => ({ text, bbox: { x0, y0, x1: x0 + w, y1: y0 + h } });
const lines = (confidence, ...ls) => ({ blocks: [{ paragraphs: [{ text: ls.map(l => l.text).join('\n'), confidence,
  bbox: { x0: 0, y0: 0, x1: 200, y1: 200 }, lines: ls }] }] });

test('a low-confidence paragraph shaped like text is kept; debris is not', () => {
  // Two 18 px columns of square glyphs, one character misread: Tesseract's confidence is 14.
  const good = lines(14, line('ここのやり方は', 40, 0, 18, 140), line('彼にいてくれ', 10, 0, 19, 120));
  assert.deepEqual(extractRegions(good, 55, { vertical: true }).map(r => r.text), ['ここのやり方は彼にいてくれ']);
  assert.equal(extractRegions(good, 55).length, 0, 'without geometry the old threshold applies');
  // Columns 51 and 31 px thick for 18 px text: not text.
  assert.equal(extractRegions(lines(41, line('和vレトニ', 0, 0, 51, 60), line('|、、', 60, 0, 31, 60)), 55, { vertical: true }).length, 0);
  // Thin columns and single glyphs read from screentone.
  assert.equal(extractRegions(lines(12, line('うう編', 40, 0, 13, 46), line('7', 25, 0, 7, 17), line('本', 0, 0, 11, 13)), 55, { vertical: true }).length, 0);
});

test('lines much thinner than the text beside them are dropped, except !!', () => {
  const r = extractRegions(lines(68, line('合コンしよーぜ', 60, 0, 19, 130), line('見たくねーよお', 30, 0, 18, 130),
    line('(~{', 0, 0, 5, 40), line('!!', 0, 140, 6, 30)), 55, { vertical: true });
  assert.equal(r[0].text, '合コンしよーぜ見たくねーよお!!');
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

import { continues, groupSentences, splitLines, parseGlossary, contextAround } from '../extension/engine/regions.js';

test('context is the lines before and after a sentence, up to three each', () => {
  const page = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  assert.deepEqual(contextAround(page, 4), { before: ['b', 'c', 'd'], after: ['f', 'g', 'h'] });
  assert.deepEqual(contextAround(page, 3, 4), { before: ['a', 'b', 'c'], after: ['f', 'g', 'h'] }); // a two-bubble sentence
  assert.deepEqual(contextAround(page, 0), { before: [], after: ['b', 'c', 'd'] });
  assert.deepEqual(contextAround(page, 7, 7, 2), { before: ['f', 'g'], after: [] });
  assert.equal(contextAround(['only'], 0), null);
});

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

import { bled } from '../extension/engine/regions.js';

test('a translation that took in its neighbour is caught', () => {
  // 参加者は戦闘不能になるか, sent with the next bubble as context, came back as the next bubble's sentence.
  const next = 'If participants leave the designated combat area for a certain period, they will be disqualified.';
  assert.equal(bled('If you leave the designated combat area for a certain period of time, you will be disqualified!', next), true);
  assert.equal(bled('Will participants become incapacitated?', next), false);
  // The bubble after it really does talk about the same area: a shared term is not a bleed.
  assert.equal(bled('By the way, the designated combat area will gradually shrink.',
    'If you leave the designated combat area for a certain period of time, you will be disqualified!'), false);
  assert.equal(bled('The battle to determine the victor is about to begin, much earlier than originally planned.',
    'The historic battle to determine the victor.'), true);
  // An echo ("Sensei…" twice) or a shared word or two is not a bleed.
  assert.equal(bled('Sensei…', 'Sensei…'), false);
  assert.equal(bled('Thank you very much.', 'Thank you.'), false);
  assert.equal(bled('SLOW お兄ちゃんのせいで', 'SLOW タケル'), false);
  assert.equal(bled('', 'anything at all here'), false);
  assert.equal(bled('The battle to determine the victor is about to begin.', 'The historic battle to determine the victor.'), true);
});
