import { useState } from 'react';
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
        </>
      )}
    </div>
  );
}
