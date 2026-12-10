// Names that must read the same on every page of a series. A katakana name called with an honorific (シンジー様) is
// learned once per series and sent with every later request as a glossary entry, so the translation server spells
// it one way throughout. The server's own spelling is kept only when it sounds like the katakana ("Alexia" for
// アレクシア, not "Cow" for コバン); otherwise the name is romanised. No extension APIs: the engine and the tests
// run the same code.

// Role words that come out several ways (Master, Teacher, Mentor): one fixed English each.
const ROLES = { '師匠': 'Master' };
// After a name, these say it is one: a word on its own (ネクタイ, ナイト) is left to the model.
const HONORIFICS = ['様', 'さま', 'さん', 'くん', '君', 'ちゃん', '殿', '卿', '先輩', '先生', '嬢', '姫'];
const TERM = new RegExp(`[\\u30A1-\\u30FA\\u30FC]{3,}|${Object.keys(ROLES).join('|')}`, 'g');

// A run of three or more katakana sounds, or a role word, in the order they appear. A repeating run (ゴリゴリ),
// one sound drawn out (ギャー, ドーン) or cut short (バタッ) is a sound effect, not a name.
export function findTerms(text) {
  const out = [];
  for (const [run] of String(text).matchAll(TERM)) {
    const word = Object.hasOwn(ROLES, run) ||
      (!/^(.+?)\1+$/.test(run) && !run.endsWith('ッ') && run.replace(/[ァィゥェォッャュョヮヵヶー]/g, '').length >= 3);
    if (word && !out.includes(run)) out.push(run);
  }
  return out;
}

// Which series a page belongs to: the host and the path up to the chapter. An address whose path names no title
// before the chapter makes the whole site one series.
export function seriesKey(url) {
  let u;
  try { u = new URL(url); } catch { return ''; }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const title = [];
  for (const raw of u.pathname.split('/').filter(Boolean)) {
    const seg = decodeURIComponent(raw).toLowerCase();
    if (/^(?:\d+|(?:ch|chap|chapter|c|ep|episode|vol|v|page|p)[-_ .]?\d.*)$/.test(seg)) break;
    if (/^(?:chapter|chapters|viewer)$/.test(seg)) return host; // an id follows, not a title
    const joined = seg.match(/^(.+?)[-_](?:ch|chap|chapter|ep|episode)[-_.]?\d.*$/);
    if (joined) { title.push(joined[1]); break; }
    title.push(seg);
  }
  return [host, ...title].join('/');
}

const KANA = {
  ア: 'a', イ: 'i', ウ: 'u', エ: 'e', オ: 'o', カ: 'ka', キ: 'ki', ク: 'ku', ケ: 'ke', コ: 'ko',
  ガ: 'ga', ギ: 'gi', グ: 'gu', ゲ: 'ge', ゴ: 'go', サ: 'sa', シ: 'shi', ス: 'su', セ: 'se', ソ: 'so',
  ザ: 'za', ジ: 'ji', ズ: 'zu', ゼ: 'ze', ゾ: 'zo', タ: 'ta', チ: 'chi', ツ: 'tsu', テ: 'te', ト: 'to',
  ダ: 'da', ヂ: 'ji', ヅ: 'zu', デ: 'de', ド: 'do', ナ: 'na', ニ: 'ni', ヌ: 'nu', ネ: 'ne', ノ: 'no',
  ハ: 'ha', ヒ: 'hi', フ: 'fu', ヘ: 'he', ホ: 'ho', バ: 'ba', ビ: 'bi', ブ: 'bu', ベ: 'be', ボ: 'bo',
  パ: 'pa', ピ: 'pi', プ: 'pu', ペ: 'pe', ポ: 'po', マ: 'ma', ミ: 'mi', ム: 'mu', メ: 'me', モ: 'mo',
  ヤ: 'ya', ユ: 'yu', ヨ: 'yo', ラ: 'ra', リ: 'ri', ル: 'ru', レ: 're', ロ: 'ro',
  ワ: 'wa', ヰ: 'i', ヱ: 'e', ヲ: 'o', ン: 'n', ヴ: 'vu', ヵ: 'ka', ヶ: 'ke', ヮ: 'wa',
};
const SMALL_Y = { ャ: 'a', ュ: 'u', ョ: 'o' };
const SMALL_VOWEL = { ァ: 'a', ィ: 'i', ゥ: 'u', ェ: 'e', ォ: 'o' };

// Hepburn, long vowels dropped (シンジー → shinji), loan sounds kept (ティ → ti, ファ → fa).
export function romanize(kana) {
  const out = [];
  let double = false;
  for (const ch of kana) {
    const last = out.length - 1;
    if (ch === 'ー') continue;
    if (ch === 'ッ') { double = true; continue; }
    let r;
    if (SMALL_Y[ch] && out[last]?.endsWith('i')) {
      const base = out.pop().slice(0, -1);
      r = /(sh|ch|j)$/.test(base) ? base + SMALL_Y[ch] : base + 'y' + SMALL_Y[ch];
    } else if (SMALL_VOWEL[ch] && last >= 0) {
      const prev = out.pop();
      const base = prev === 'u' ? 'w' : prev === 'i' ? 'y' : prev.replace(/[aeiou]$/, '');
      r = base + SMALL_VOWEL[ch];
    } else {
      r = KANA[ch] ?? SMALL_Y[ch] ?? SMALL_VOWEL[ch] ?? '';
    }
    if (double && r) { r = (r.startsWith('ch') ? 't' : r[0]) + r; double = false; }
    out.push(r);
  }
  return out.join('');
}

// The consonants as Japanese hears them: l and r are one sound, so are b and v, j and z; vowels, h, w and y vary.
const skeleton = s => s
  .replace(/sh/g, 's').replace(/ch/g, 't').replace(/ts/g, 't').replace(/th/g, 's')
  .replace(/l/g, 'r').replace(/v/g, 'b').replace(/j/g, 'z').replace(/f/g, 'h')
  .replace(/[aeiouywh]/g, '').replace(/(.)\1+/g, '$1');
// English spelling to plain sounds: silent letters out, an r before a consonant or at the end is not said.
const spoken = s => s.toLowerCase().replace(/[^a-z]/g, '')
  .replace(/^kn/, 'n').replace(/gh/g, '').replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/x/g, 'ks')
  .replace(/q/g, 'k').replace(/c(?=[eiy])/g, 's').replace(/c(?!h)/g, 'k').replace(/m(?=[bp])/g, 'n')
  .replace(/r(?![aeiouy])/g, '');

export function sameSound(romaji, english) {
  const a = skeleton(romaji), b = skeleton(spoken(english));
  return !!a && a === b;
}

// The name in a translation of "シンジー様": "To Ms. Shinzui." → "Shinzui".
function nameIn(answer) {
  let s = String(answer ?? '').trim().replace(/^["'“‘(]+|["'”’).!?,…~]+$/g, '').trim();
  for (let t; (t = s.replace(/^(?:to|dear|mr|mrs|ms|miss|mister|sir|madam|lady|lord|master|my|your|o)\.?\s+/i, '')) !== s;) s = t;
  return s.replace(/[-\s](?:sama|san|kun|chan|dono)$/i, '').trim();
}

// The English for a term the page calls by name: the server's spelling if it sounds the same, else romanised.
export function pickTerm(term, answer) {
  if (Object.hasOwn(ROLES, term)) return ROLES[term];
  const name = nameIn(answer), reading = romanize(term);
  if (/^[A-Za-z][A-Za-z' .-]*$/.test(name) && name.split(/\s+/).length <= 3 && sameSound(reading, name)) return name;
  return reading ? reading[0].toUpperCase() + reading.slice(1) : null;
}

// Learns the terms among `terms` that the page's texts call by name (and the role words), in one request: each
// name with 様 after it, which makes the model read it as a name. translator: { translateBatch(texts) }, sent no
// glossary. Returns { japanese: english }.
export async function learnTerms(terms, texts, translator) {
  const learned = {};
  const names = [];
  for (const term of terms) {
    if (Object.hasOwn(ROLES, term)) learned[term] = ROLES[term];
    else if (texts.some(t => HONORIFICS.some(h => t.includes(term + h)))) names.push(term);
  }
  if (!names.length) return learned;
  const answers = await translator.translateBatch(names.map(t => t + '様')).catch(() => []);
  names.forEach((term, i) => {
    if (answers[i] == null) return; // the server failed: try again on a later page
    const english = pickTerm(term, answers[i]);
    if (english) learned[term] = english;
  });
  return learned;
}
