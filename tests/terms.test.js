import test from 'node:test';
import assert from 'node:assert/strict';
import { findTerms, seriesKey, romanize, sameSound, pickTerm, learnTerms } from '../extension/engine/terms.js';

test('names are found in katakana, without the honorific after them', () => {
  assert.deepEqual(findTerms('シンジー様!!'), ['シンジー']);
  assert.deepEqual(findTerms('ナズノの…師匠のおかげで!!'), ['ナズノ', '師匠']);
  assert.deepEqual(findTerms('私コバンに勝ってしまいましたの'), ['コバン']);
  assert.deepEqual(findTerms('ララノア様とアレクシア様、ララノア様'), ['ララノア', 'アレクシア']);
});

test('sound effects and short katakana are not names', () => {
  assert.deepEqual(findTerms('ゴリゴリ'), []);     // a repeating run
  assert.deepEqual(findTerms('ギャー!!'), []);     // one sound, drawn out
  assert.deepEqual(findTerms('ドーン'), []);
  assert.deepEqual(findTerms('バタッ'), []);       // cut short
  assert.deepEqual(findTerms('ねえ…ちょっと'), []);
});

test('a series is the host and the title, without the chapter', () => {
  assert.equal(seriesKey('https://site.example/manga/eminence-in-shadow/ch-86-1'), 'site.example/manga/eminence-in-shadow');
  assert.equal(seriesKey('https://www.site.example/manga/eminence-in-shadow/chapter-87/page/2?x=1'), 'site.example/manga/eminence-in-shadow');
  assert.equal(seriesKey('https://site.example/read/eminence-in-shadow-chapter-86'), 'site.example/read/eminence-in-shadow');
  assert.equal(seriesKey('https://site.example/title/12345'), 'site.example/title');
  // A chapter address that names no title: the whole site is one series.
  assert.equal(seriesKey('https://reader.example/chapter/0f3c2a/1'), 'reader.example');
  assert.equal(seriesKey('not a url'), '');
});

test('katakana is romanised the Hepburn way, long vowels dropped', () => {
  assert.equal(romanize('シンジー'), 'shinji');
  assert.equal(romanize('コバン'), 'koban');
  assert.equal(romanize('アレクシア'), 'arekushia');
  assert.equal(romanize('シャドウ'), 'shadou');
  assert.equal(romanize('ティッシュ'), 'tisshu');
});

test('an English spelling agrees with the katakana when it sounds the same', () => {
  assert.ok(sameSound('arekushia', 'Alexia'));
  assert.ok(sameSound('raranoa', 'Lara Noa'));
  assert.ok(sameSound('shadou', 'Shadow'));
  assert.ok(sameSound('koban', 'Koban'));
  assert.ok(sameSound('paatii', 'Party'));
  assert.ok(!sameSound('koban', 'Cow'));
  assert.ok(!sameSound('nazuno', 'Nazo'));
  assert.ok(!sameSound('naito', 'Sir'));
  assert.ok(!sameSound('batan', 'Click'));
});

test("the server's spelling is kept when it sounds like the name; otherwise the name is romanised", () => {
  assert.equal(pickTerm('コバン', 'Mr. Koban'), 'Koban');
  assert.equal(pickTerm('アレクシア', 'Dear Alexia'), 'Alexia');
  assert.equal(pickTerm('ナズノ', 'To Mr. Nazuno.'), 'Nazuno');
  assert.equal(pickTerm('シャドウ', 'Lord Shadow'), 'Shadow');
  assert.equal(pickTerm('コバン', 'Cow'), 'Koban');
  assert.equal(pickTerm('シンジー', ''), 'Shinji');
  assert.equal(pickTerm('師匠', 'Teacher'), 'Master');
});

test('only names the page calls with an honorific are learned, in one request with no glossary', async () => {
  const asked = [];
  const translator = { translateBatch: async texts => { asked.push(...texts); return ['Mr. Koban', 'Cow']; } };
  const learned = await learnTerms(['コバン', 'ナイト', 'シンジー', '師匠'], ['シンジー様!!', '師匠の剣', 'コバンさん', '私のナイトが'], translator);
  assert.deepEqual(asked, ['コバン様', 'シンジー様']);
  assert.deepEqual(learned, { 'コバン': 'Koban', 'シンジー': 'Shinji', '師匠': 'Master' });
});

test('a failed request learns nothing but the fixed role words', async () => {
  const translator = { translateBatch: async texts => texts.map(() => null) };
  assert.deepEqual(await learnTerms(['コバン', '師匠'], ['コバン様'], translator), { '師匠': 'Master' });
});
