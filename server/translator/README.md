# Local translation server

A translation-only model running on your own PC, which the extension uses for whole-sentence translation. The extension still reads the Japanese; this server only translates it. Nothing leaves your machine.

| | **TranslateGemma-4B** (default) | **CAT-Translate-0.8B** (`--model cat`) |
| --- | --- | --- |
| Made by | [Google](https://huggingface.co/google/translategemma-4b-it), built for translation | [CyberAgent](https://huggingface.co/cyberagent/CAT-Translate-0.8b) |
| Download | 2.5 GB (4-bit GGUF) | 528 MB (4-bit GGUF) |
| Memory | about 3.5 GB of RAM | about 1 GB of RAM |
| Speed, 4 CPU cores | about 1 s per bubble | about 0.2 s per bubble |
| Quality | natural dialogue; keeps one line per bubble | often drops half a sentence; can answer with its own instructions on one-character bubbles |
| Licence | [Gemma Terms of Use](https://ai.google.dev/gemma/terms) | MIT |

Both are downloaded once from a pinned revision and checked against their SHA-256. With a GPU, both are much faster. Chrome's quick translation shows first, and the server's replaces it bubble by bubble. The extension also reads pages ahead, so most of the wait happens before you reach a page.

**Address:** `http://127.0.0.1:8687`. The server only listens on your own machine.

## Start it

You need [Python 3.10 or newer](https://www.python.org/downloads/). On Windows, tick "Add python.exe to PATH" during setup.

| System | Command |
| --- | --- |
| Windows | Right-click `start.ps1` → **Run with PowerShell** (or `powershell -ExecutionPolicy Bypass -File start.ps1`) |
| macOS / Linux | `./start.sh` |

The first run creates a Python environment and downloads the model, then prints **Ready**. Leave the window open while you read. Press Ctrl+C to stop.

### Or from a small window

Double-click **`Translation Server.pyw`**. It opens a window with **Start** and **Stop** and no console:

- A light shows whether the server is stopped, starting or running, and which model and backend it uses. Below it, the server's messages appear as they come.
- Choose the model there: TranslateGemma, or the smaller CAT-Translate.
- Tick **Start the server when this window opens** to have it start by itself.
- **Add desktop shortcut** puts an icon on your desktop that opens the window.
- **Stop** also stops a server started from `start.ps1` or another window. It asks Ollama to drop the model from memory at once, rather than after its usual five idle minutes.
- Closing the window stops the server it started.

The first start sets up the Python environment, as `start.ps1` does. The window needs Python's tkinter, which the python.org installer includes.

### If llama.cpp can't run on your PC

The server checks llama.cpp in a separate process before using it. On Windows this check often fails:

- your Python may have no prebuilt llama.cpp package;
- the package may crash because it was built for a different processor (`Windows Error 0xc000001d`).

The server then uses **Ollama** instead:

1. Install Ollama from [ollama.com](https://ollama.com), or run `winget install Ollama.Ollama` in a terminal. It uses your GPU automatically.
2. Run the start script again. The server starts Ollama if it isn't running and downloads the model into it on first run (2.5 GB, or 528 MB with `--model cat`). It sends the model's exact prompt format, so you don't change any Ollama settings. The server talks to Ollama directly, not the browser.

If neither llama.cpp nor Ollama can start, the window says why. **Test connection** in the extension shows the same message.

## Is my PC fast enough?

When it starts, the server translates a test sentence and prints the speed, for example:

```
Speed check: 1.6 s for a short speech bubble, on the processor (CPU).
```

**Test connection** in the extension shows the same number. As a guide:

| Seconds per bubble | What reading feels like | What helps |
| --- | --- | --- |
| under 1.5 | better translations follow almost at once | nothing needed |
| 1.5 to 4 | quick translations first; the better ones fill in within a page or two | nothing needed, or `--model cat` |
| over 4 | the better translations lag well behind | `--model cat` (about 5x faster), or a graphics card |

- **Graphics card:** Ollama uses an NVIDIA card with 4 GB or more of memory by itself (some recent AMD cards too). That brings TranslateGemma down to a fraction of a second per bubble. Graphics built into the processor (Intel/AMD integrated) don't help; the model then runs on the processor.
- **Memory:** TranslateGemma needs about 3.5 GB of free RAM: 8 GB in the PC is the minimum, 16 GB is comfortable. With less, use `--model cat`.

However slow the server is, it never holds the page up. Pages are read and shown with Chrome's quick translation at once. The server works through what is on screen first, and drops work for pages you've left.

## Turn it on in the extension

1. In **Settings**, choose **Chrome Translator** as the provider. Not *Local Server*: that is a different server that reads the pages itself.
2. Turn on **Behavior → Use the local translation server (TranslateGemma)**.
3. Click **Test connection**. It should say *TranslateGemma-4B (Q4_K_M) ready*.
4. Optional: add names under **Names and terms**, one per line, for example `タケル = Takeru`.

If the server is off, the extension falls back to Chrome's translator by itself.

## What it adds over the built-in translator

- **Whole sentences:** a sentence split across bubbles (「お兄ちゃんのせいで」「私の人生は始まっちゃったの、」…) is sent as one text with a line per bubble. The model sees the whole sentence, and each line goes back to its own bubble. If the model merges the lines, those bubbles are translated one by one instead, so text never lands in the wrong bubble.
- **Names:** names are written in from your list before translation, so they come out exactly as you wrote them.
- **Names per series:** a katakana name the page calls with an honorific (シンジー様, コバンさん) is learned once for the series and spelled the same way on every later page. The server's own spelling is kept only if it sounds like the katakana ("Alexia" for アレクシア); otherwise the name is romanised ("Koban" rather than "Cow" for コバン). 師匠 is always "Master". Learned names are listed under **Learned names**, one list per series: correct a spelling there, or clear its English to stop using it. Your own **Names and terms** win over learned ones. A word on its own (ネクタイ, ナイト) is never learned, so a name the pages never call with an honorific is not learned either.
- **Safety checks:**
  - repeated phrases are blocked;
  - output length is capped;
  - replies about the task instead of a translation ("Translate the following Japanese text…", "I can't understand this text") are blocked;
  - output that isn't English is retried once, then replaced by the built-in translator.

A 4B model still misses some puns, sarcasm and subtle tone. Misread text from the page (OCR errors) also comes out as nonsense, because the model translates whatever it is given.

## Options

```
python translator_server.py --model cat              # smaller, faster model
python translator_server.py --port 8687 --threads 8
python translator_server.py --backend ollama --ollama-url http://127.0.0.1:11434
python -m unittest test_translator_server   # tests, no model needed
```
