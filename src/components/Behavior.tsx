import { useEffect, useState } from 'react';
import { Toggle, TextField } from './ui';
import { ConnectionTester } from './ConnectionTester';

// Accurate mode downloads a comic text/bubble detector and manga-ocr (Apache-2.0, ~128 MB) from pinned
// Hugging Face revisions, verified by SHA-256. Hugging Face allows cross-origin downloads, so no extra
// permission is needed.
export function AccurateModeToggle({ enabled, onChange }: { enabled: boolean; onChange: (v: boolean) => void }) {
  const [status, setStatus] = useState('');
  const toggle = async (on: boolean) => {
    if (!on) {
      onChange(false);
      await chrome.runtime.sendMessage({ action: 'engine_forward', message: { action: 'accurate_remove' } });
      setStatus('Accurate mode models removed.');
      return;
    }
    setStatus('Downloading and verifying models (about 128 MB)…');
    const res = await chrome.runtime.sendMessage({ action: 'engine_forward', message: { action: 'accurate_install' } });
    if (res?.error) { setStatus(`Download failed: ${res.error}`); return; }
    onChange(true);
    setStatus('Accurate mode ready.');
  };
  return (
    <div>
      <Toggle
        checked={enabled}
        onChange={toggle}
        label="Accurate mode (manga-ocr + comic text detector)"
        description="Re-reads bubbles Tesseract is unsure about with manga-ocr, and finds grey bubbles, narration and text drawn on the art. Downloads about 128 MB once from Hugging Face. Adds roughly 0.3–0.4 s per extra bubble plus ~0.3 s per screen on a 4-core CPU."
      />
      {status && <p className="mt-2 text-xs text-[var(--color-muted)]">{status}</p>}
    </div>
  );
}

export function AutoSites({ sites }: { sites: string[] }) {
  if (!sites?.length) {
    return <p className="text-xs text-[var(--color-muted)]">Use “Always translate on this site” in the popup to translate a site’s pages automatically.</p>;
  }
  return (
    <div>
      <p className="text-sm font-medium text-[var(--color-text)]">Always translated sites</p>
      <ul className="mt-2 space-y-1">
        {sites.map((origin) => (
          <li key={origin} className="flex items-center justify-between rounded border border-[var(--color-border)] px-3 py-1.5 text-sm">
            <span className="font-mono">{origin}</span>
            <button
              className="text-xs text-[var(--color-muted)] hover:text-[var(--color-text)]"
              onClick={() => chrome.runtime.sendMessage({ action: 'register_site', origin, enable: false })}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

// Local translation server (server/translator): TranslateGemma-4B on this PC, whole sentences and a name list.
export function TranslatorServerCard({ enabled, url, glossary, update }: {
  enabled: boolean; url: string; glossary: string;
  update: (patch: { translatorServer?: boolean; translatorServerUrl?: string; glossary?: string }) => void;
}) {
  return (
    <div className="space-y-4">
      <Toggle
        checked={enabled}
        onChange={(v) => update({ translatorServer: v })}
        label="Use the local translation server (TranslateGemma)"
        description="Translates whole sentences, including ones split across bubbles, with your name list. Chrome's quick translation shows first and is replaced when the server answers. Falls back to the built-in translator if the server is off."
      />
      {enabled && (
        <>
          <TextField label="Server address" value={url} onChange={(v) => update({ translatorServerUrl: v })} placeholder="http://127.0.0.1:8687" mono />
          <ConnectionTester provider="translator" />
          <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel-2)]/50 p-3 text-xs text-[var(--color-muted)]">
            <p className="font-semibold text-[var(--color-text)]">Start the server (needs Python 3.10 or newer)</p>
            <pre className="mt-2 overflow-x-auto rounded bg-[var(--color-bg)] p-2.5 font-mono text-[12px] leading-relaxed">{`Windows:      server\\translator\\start.ps1   (right-click > Run with PowerShell)
macOS/Linux:  server/translator/start.sh`}</pre>
            <p className="mt-2">First start downloads the model (2.5 GB). Keep the window open while you read. On a slow PC, add <span className="font-mono">--model cat</span> for a smaller, faster but weaker model (528 MB).</p>
          </div>
          <label className="block">
            <span className="text-sm font-medium text-[var(--color-text)]">Names and terms</span>
            <span className="mt-0.5 block text-xs text-[var(--color-muted)]">One per line, Japanese = English. Used exactly as written, e.g. タケル = Takeru, お兄ちゃん = Onii-chan.</span>
            <textarea
              className="mt-2 h-28 w-full rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-2 font-mono text-sm"
              value={glossary}
              onChange={(e) => update({ glossary: e.target.value })}
              placeholder={'タケル = Takeru\nユイ = Yui'}
            />
          </label>
          <LearnedNames />
        </>
      )}
    </div>
  );
}

// Names the engine learned per series, stored by the background under "glossary:<series>" as { japanese: english }.
// A line the user deletes stays stored with an empty English: not used, and not learned again.
const SERIES_PREFIX = 'glossary:';
type Names = Record<string, string>;
const namesToText = (names: Names) => Object.entries(names).map(([ja, en]) => `${ja} = ${en}`).join('\n');
function textToNames(text: string, before: Names): Names {
  const out: Names = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([^=#\s][^=#]*?)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2];
  }
  for (const ja of Object.keys(before)) if (!(ja in out)) out[ja] = '';
  return out;
}
const sameNames = (a: Names, b: Names) => namesToText(a) === namesToText(b);

function LearnedNames() {
  const [names, setNames] = useState<Record<string, Names>>({});
  const [texts, setTexts] = useState<Record<string, string>>({});
  useEffect(() => {
    // Keep what the user is typing unless the stored names really changed (the background learned one).
    const take = (series: string, value: Names | undefined) => {
      setNames((prev) => {
        const next = { ...prev };
        if (value) next[series] = value; else delete next[series];
        return next;
      });
      setTexts((prev) => {
        const next = { ...prev };
        if (!value) delete next[series];
        else if (prev[series] === undefined || !sameNames(textToNames(prev[series], value), value)) next[series] = namesToText(value);
        return next;
      });
    };
    chrome.storage.local.get(null).then((all) => {
      for (const [key, value] of Object.entries(all)) if (key.startsWith(SERIES_PREFIX)) take(key.slice(SERIES_PREFIX.length), value as Names);
    });
    const handler = (changes: Record<string, chrome.storage.StorageChange>, area: chrome.storage.AreaName) => {
      if (area !== 'local') return;
      for (const [key, change] of Object.entries(changes)) if (key.startsWith(SERIES_PREFIX)) take(key.slice(SERIES_PREFIX.length), change.newValue as Names | undefined);
    };
    chrome.storage.onChanged.addListener(handler);
    return () => chrome.storage.onChanged.removeListener(handler);
  }, []);

  const edit = (series: string, text: string) => {
    setTexts((prev) => ({ ...prev, [series]: text }));
    chrome.storage.local.set({ [SERIES_PREFIX + series]: textToNames(text, names[series] || {}) });
  };
  const all = Object.keys(names).sort();
  if (!all.length) {
    return <p className="text-xs text-[var(--color-muted)]">Names called with an honorific, e.g. シンジー様, are learned per series as you read and listed here.</p>;
  }
  return (
    <div>
      <p className="text-sm font-medium text-[var(--color-text)]">Learned names</p>
      <span id="learned-names-help" className="mt-0.5 block text-xs text-[var(--color-muted)]">
        Learned as you read, so a name is spelled the same on every page of a series. Correct one here; clear its English to stop using it. Names and terms win over these. Remove forgets a series: its names are learned again as you read.
      </span>
      <ul className="mt-2 space-y-4">
        {all.map((series, i) => (
          <li key={series}>
            <div className="flex items-center justify-between text-sm">
              <label htmlFor={`learned-names-${i}`} className="min-w-0 break-all font-mono text-[var(--color-text)]">{series}</label>
              <button
                className="text-xs text-[var(--color-muted)] hover:text-[var(--color-text)]"
                onClick={() => chrome.storage.local.remove(SERIES_PREFIX + series)}
              >
                Remove
              </button>
            </div>
            <textarea
              id={`learned-names-${i}`}
              aria-describedby="learned-names-help"
              className="mt-2 h-28 w-full rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-2 font-mono text-sm"
              value={texts[series] ?? ''}
              onChange={(e) => edit(series, e.target.value)}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}
