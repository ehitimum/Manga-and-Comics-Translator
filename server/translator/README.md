# Local translation server (CAT-Translate-0.8B)

A small translation-only model running on your own PC, which the extension uses for whole-sentence translation. The extension still reads the Japanese; this server only translates it. Nothing leaves your machine.

- **Model:** [CyberAgent CAT-Translate-0.8B](https://huggingface.co/cyberagent/CAT-Translate-0.8b) (MIT licence), 4-bit GGUF, 528 MB. Downloaded once from a pinned revision and checked against its SHA-256.
- **Load:** about 1 GB of RAM. On a 4-core CPU a page of 8 bubbles takes about 2 s; with a GPU it is faster. Because the extension reads pages ahead, most of that wait happens before you reach the page.
- **Address:** `http://127.0.0.1:8687`. The server only listens on your own machine.

## Start it

You need [Python 3.10 or newer](https://www.python.org/downloads/). On Windows, tick "Add python.exe to PATH" during setup.

| System | Command |
| --- | --- |
| Windows | Right-click `start.ps1` → **Run with PowerShell** (or `powershell -ExecutionPolicy Bypass -File start.ps1`) |
| macOS / Linux | `./start.sh` |

The first run creates a Python environment and downloads the model, then prints **Ready**. Leave the window open while you read. Press Ctrl+C to stop.

**If your Python has no prebuilt llama.cpp package,** which is common on Windows, the script says so and the server uses **Ollama** instead:

1. Install Ollama from [ollama.com](https://ollama.com). It runs in the background and uses your GPU automatically.
2. Run the start script again. The server downloads the model into Ollama on first run and sends it the model's exact prompt format. You don't need to change any Ollama settings, because the server talks to Ollama directly, not the browser.

## Turn it on in the extension

1. Open **Settings → Behavior → Use the local translation server (CAT-Translate)**.
2. Click **Test connection**. It should say *CAT-Translate-0.8B (Q4_K_M) ready*.
3. Optional: add names under **Names and terms**, one per line, for example `タケル = Takeru`.

If the server is off, the extension falls back to Chrome's translator by itself.

## What it adds over the built-in translator

- **Whole sentences:** sentences split across bubbles (「お兄ちゃんのせいで」「私の人生は始まっちゃったの、」…) are joined, translated as one sentence, and split back over the bubbles.
- **Names:** names are written in from your list before translation, so they come out exactly as you wrote them.
- **Safety checks:**
  - repeated phrases are blocked;
  - output length is capped;
  - output that isn't English is retried once, then replaced by the built-in translator.

Small models still miss puns, sarcasm and subtle tone. Those need a much larger model.

## Options

```
python translator_server.py --port 8687 --threads 8
python translator_server.py --backend ollama --ollama-url http://127.0.0.1:11434
python -m unittest test_translator_server   # tests, no model needed
```
