"""
Manga Translator Pro — local translation server.

The Chrome extension reads the Japanese text; this server only translates it. It runs a translation-only
model on your own PC, so nothing leaves the machine.

    python translator_server.py                  # TranslateGemma-4B on http://127.0.0.1:8687
    python translator_server.py --model cat      # CAT-Translate-0.8B: 5x faster, weaker on dialogue
    python translator_server.py --port 9000 --threads 8

Models (downloaded on first start from a pinned Hugging Face revision; the SHA-256 is checked):
    translategemma  Google TranslateGemma-4B, 4-bit, 2.5 GB, about 3.5 GB of RAM. Gemma Terms of Use.
    cat             CyberAgent CAT-Translate-0.8B, 4-bit, 528 MB, about 1 GB of RAM. MIT licence.

Backends (chosen automatically):
    llama.cpp  — if the llama-cpp-python package is installed and runs on this CPU. That is checked in a
                 separate process first, because a package built for another CPU crashes when it starts.
    Ollama     — otherwise; install Ollama (https://ollama.com). The server starts Ollama if it is installed
                 but not running, pulls the model into it, and sends it the model's exact prompt format,
                 so no Ollama settings are needed.

API
    GET  /health      -> {"ok": true, "name": "mtp-translator", "api": 3, "model": "...", "context": bool, "ready": bool,
                          "backend": "llama.cpp" | "Ollama" | null, "error": "why the model could not start" | null}
    POST /translate   {"items": [{"id": "1", "text": "...", "context": {"before": [...], "after": [...]}}],
                       "glossary": {"タケル": "Takeru"}}
                      -> {"results": [{"id": "1", "text": "...", "ok": true}], "ms": 123}
    A text may hold several lines, one per speech bubble of a sentence. The answer then has exactly as many
    lines, in the same order; a line is empty where that bubble could not be translated.
    "context" (optional) holds the speech bubbles before and after the text, up to three each. TranslateGemma
    gets them as hints, so it can tell who is speaking and what a short line means; only the text is
    translated, and an answer that takes in the context lines is replaced by a translation without them.
    Models without a context prompt ("context": false in /health) ignore it.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

NAME = "mtp-translator"
API_VERSION = 3  # 3: items may carry context {"before": [...], "after": [...]}

# The prompts are each model's own chat template for one Japanese → English request, rendered from the
# template stored in the GGUF file (llama.cpp and Ollama add the BOS token themselves).
GEMMA_HEAD = (
    "<start_of_turn>user\nYou are a professional Japanese (ja) to English (en) translator. Your goal is to "
    "accurately convey the meaning and nuances of the original Japanese text while adhering to English grammar, "
    "vocabulary, and cultural sensitivities.\nProduce only the English translation, without any additional "
    "explanations or commentary."
)
GEMMA_TAIL = "{text}<end_of_turn>\n<start_of_turn>model\n"
GEMMA_PROMPT = GEMMA_HEAD + " Please translate the following Japanese text into English:\n\n\n" + GEMMA_TAIL
# The same request with the bubbles around it as context, which settles who is speaking and what is meant.
# Tried against a marked window of all the lines: TranslateGemma kept to the one text this way in 12 of 12
# test bubbles, and translated every line of the window the other way.
GEMMA_CONTEXT_PROMPT = (GEMMA_HEAD + " The text is speech from a manga.{context}\n"
                        "Please translate only the following Japanese text into English:\n\n\n" + GEMMA_TAIL)
MAX_CONTEXT = 3  # lines on each side
CAT_PROMPT = "<|user|>Translate the following Japanese text into English.\n\n{text}</s><|assistant|>"

MODELS = {
    "translategemma": {
        "name": "TranslateGemma-4B (Q4_K_M)",
        "url": "https://huggingface.co/bullerwins/translategemma-4b-it-GGUF/resolve/"
               "7c938465a870d8624bcfa98a8e4a3510053c19a8/translategemma-4b-it-Q4_K_M.gguf",
        "sha256": "7f7357c14abd9da4eb200b38b05da502cd6e10d7e1d403fbc9f78c19f3209b72",
        "bytes": 2489909312,
        "file": "translategemma-4b-it-Q4_K_M.gguf",
        "ollama": "hf.co/bullerwins/translategemma-4b-it-GGUF:Q4_K_M",
        "prompt": GEMMA_PROMPT,
        "context_prompt": GEMMA_CONTEXT_PROMPT,
        "stop": ["<end_of_turn>"],
        "penalties": (1.0, 1.15),  # a penalty bends faithful translations; only the retry uses one
    },
    "cat": {
        "name": "CAT-Translate-0.8B (Q4_K_M)",
        "url": "https://huggingface.co/mmnga-o/CAT-Translate-0.8b-gguf/resolve/"
               "c770a1944b55223ccbe766c770882c30c9866445/CAT-Translate-0.8b-Q4_K_M.gguf",
        "sha256": "4218077dd3189e2037b8535c1135d9365c4231861ae7d88a56dc5538468a1bc2",
        "bytes": 528204736,
        "file": "CAT-Translate-0.8b-Q4_K_M.gguf",
        "ollama": "hf.co/mmnga-o/CAT-Translate-0.8b-gguf:Q4_K_M",
        "prompt": CAT_PROMPT,
        "stop": ["</s>"],
        "penalties": (1.15, 1.35),  # small models loop without one
    },
}
DEFAULT_MODEL = "translategemma"
OLLAMA_DEFAULT = "http://127.0.0.1:11434"
INSTALL_OLLAMA = "Install it from https://ollama.com (on Windows you can also run: winget install Ollama.Ollama)"


class BackendError(RuntimeError):
    """The model could not be started. The message says what to do; /health passes it to the extension."""


MAX_ITEMS, MAX_CHARS = 64, 600
N_CTX = 1024  # prompt (~90 tokens) + the longest allowed text + max_tokens_for() fit; a smaller cache is faster
RETRY_ON = {"repetition", "not English"}  # the retry uses a stronger repeat penalty, which helps only these

JAPANESE = re.compile(r"[぀-ヿ一-鿿]")
# A reply about the task instead of a translation ("Translate the following Japanese text…", "I can't
# understand this text"), which small models give for one-character or misread bubbles.
META = re.compile(r"translat|japanese|\btext\b|romaji|as an ai|please provide|"
                  r"i (?:can(?:no|')?t|am unable to|'m unable to|do(?:n't| not)) (?:understand|translate|help)", re.I)
# ...unless the Japanese itself is about translation, Japan or writing.
META_SOURCE = re.compile(r"訳|日本|英語|テキスト|文字|文章|メール|言葉")


# ---------------------------------------------------------------- translation logic (no model needed)

def apply_glossary(text: str, glossary: dict[str, str]) -> str:
    """Write known names in Latin letters into the Japanese; the model copies them through unchanged."""
    for ja in sorted(glossary, key=len, reverse=True):
        en = glossary[ja]
        if ja and en:
            text = text.replace(ja, en)
    return text


def clean_context(context, glossary: dict[str, str]) -> dict | None:
    """The nearest MAX_CONTEXT lines on each side, with known names written in; None when there are none."""
    if not isinstance(context, dict):
        return None
    def side(key, nearest_last):
        lines = [str(line).strip()[:MAX_CHARS] for line in (context.get(key) or []) if isinstance(line, str) and line.strip()]
        lines = lines[-MAX_CONTEXT:] if nearest_last else lines[:MAX_CONTEXT]
        return [apply_glossary(line, glossary) for line in lines]
    before, after = side("before", True), side("after", False)
    return {"before": before, "after": after} if before or after else None


def format_context(context: dict) -> str:
    out = ""
    if context.get("before"):
        out += ("\nThe manga dialogue just before it (context only, do not translate):\n"
                + "\n".join(f"「{line}」" for line in context["before"]))
    if context.get("after"):
        out += ("\nThe dialogue just after it (context only, do not translate):\n"
                + "\n".join(f"「{line}」" for line in context["after"]))
    return out


def build_prompt(model: dict, text: str, context: dict | None = None) -> str:
    """The model's prompt for one text; with context when the model has a context prompt."""
    if context and model.get("context_prompt"):
        return model["context_prompt"].format(text=text, context=format_context(context))
    return model["prompt"].format(text=text)


def context_leaked(source: str, english: str, lines: int) -> bool:
    """A context answer that took in more than its own text: more lines than asked for, or far longer than a
    translation of the source alone (plain translations ran up to ~6 characters per Japanese character)."""
    return len(english.split("\n")) > lines or len(english) > 6 * len(source) + 40


def max_tokens_for(text: str) -> int:
    """Generous for real sentences, tight enough that a runaway loop ends quickly."""
    return min(256, 16 + len(text) * 4)


def looks_repetitive(text: str) -> bool:
    words = text.split()
    if len(words) < 9:
        return False
    grams = [" ".join(words[i:i + 4]) for i in range(len(words) - 3)]
    return max(grams.count(g) for g in set(grams)) >= 3


def check(source: str, english: str) -> str | None:
    """Reason to reject a translation, or None if it is usable."""
    if not english.strip():
        return "empty"
    if JAPANESE.search(english):
        return "not English"
    if META.search(english) and not META_SOURCE.search(source):
        return "not a translation"
    if looks_repetitive(english):
        return "repetition"
    if len(english) > 12 * max(1, len(source)) + 40:
        return "too long"
    return None


def clean(english: str) -> str:
    """Tidy each line; blank lines go, so one line stays one bubble."""
    lines = []
    for line in english.strip().split("\n"):
        line = line.strip().strip('"“”「」『』').strip()
        line = re.sub(r"\s*\((?:[^()]*=[^()]*)\)\s*$", "", line)  # stray "(name = name)" notes
        line = re.sub(r"\s{2,}", " ", line)
        if line:
            lines.append(line)
    return "\n".join(lines)


class Translator:
    """`generate(japanese, max_tokens, repeat_penalty[, context]) -> str` runs the model (swappable for tests);
    the backend wraps the text in the model's prompt, with the context when one is given."""

    def __init__(self, generate, penalties=(1.15, 1.35)):
        self.generate = generate
        self.penalties = penalties
        self.cache: dict[str, str] = {}
        self.lock = threading.Lock()

    def translate(self, text: str, glossary: dict[str, str], context: dict | None = None) -> dict:
        """One bubble, or one sentence over several bubbles as lines. Lines come back one for one: if the
        model merges or splits them, each line is translated on its own instead. `context` holds the
        bubbles before and after, as hints only."""
        lines = [line.strip() for line in text.split("\n") if line.strip()]
        if len(lines) < 2:
            return self.translate_one(" ".join(lines), glossary, context)
        # Each bubble as its own quoted line: TranslateGemma kept 8 of 8 test sentences line for line
        # this way, against 5 of 8 with bare lines (numbered lines also held, but read like a list).
        whole = self.translate_one("\n".join(f"「{line}」" for line in lines), glossary, context, lines=len(lines))
        if whole["ok"] and len(whole["text"].split("\n")) == len(lines):
            return whole
        parts = [self.translate_one(line, glossary) for line in lines]
        if not any(p["ok"] for p in parts):
            return {"text": "", "ok": False, "reason": parts[0].get("reason", "empty")}
        return {"text": "\n".join(p["text"] for p in parts), "ok": True}

    def translate_one(self, text: str, glossary: dict[str, str], context: dict | None = None, lines: int = 1) -> dict:
        source = apply_glossary(text.strip(), glossary)
        context = clean_context(context, glossary)
        if context:
            key = "\x00".join([source, "\x01".join(context["before"]), "\x01".join(context["after"])])
            if key in self.cache:
                return {"text": self.cache[key], "ok": True, "cached": True}
            english, reason = self.run(source, context)
            if english is not None and not context_leaked(source, english, lines):
                self.cache[key] = english
                return {"text": english, "ok": True}
            if reason == "model error":
                return {"text": "", "ok": False, "reason": reason}
            # The context answer failed or took in other lines: translate the text on its own instead.
        if source in self.cache:
            return {"text": self.cache[source], "ok": True, "cached": True}
        english, reason = self.run(source)
        if english is None:
            return {"text": "", "ok": False, "reason": reason}
        self.cache[source] = english
        return {"text": english, "ok": True}

    def run(self, source: str, context: dict | None = None) -> tuple[str | None, str | None]:
        """(translation, None), or (None, why not)."""
        reason = "empty"
        for penalty in self.penalties:
            try:
                with self.lock:
                    raw = (self.generate(source, max_tokens_for(source), penalty, context) if context
                           else self.generate(source, max_tokens_for(source), penalty))
                english = clean(raw)
            except Exception as error:  # e.g. Ollama was closed: fail this text, keep serving the rest
                print(f"Translation failed: {describe(error)}", flush=True)
                return None, "model error"
            reason = check(source, english)
            if reason is None:
                return english, None
            if reason not in RETRY_ON:  # retrying costs a whole generation; only a penalty-fixable fault is worth it
                break
        return None, reason


# ---------------------------------------------------------------- model download and loading

def model_path(directory: Path, model: dict) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / model["file"]
    if path.exists() and path.stat().st_size == model["bytes"]:
        return path
    tmp = path.with_suffix(".part")
    print(f"Downloading {model['name']} ({model['bytes'] // 1_000_000} MB, first run only) …", flush=True)
    digest = hashlib.sha256()
    try:
        with urllib.request.urlopen(model["url"], timeout=60) as response, open(tmp, "wb") as out:
            done = 0
            while chunk := response.read(1 << 20):
                out.write(chunk)
                digest.update(chunk)
                done += len(chunk)
                print(f"\r  {done * 100 // model['bytes']:3d}%", end="", flush=True)
    except OSError as error:
        raise BackendError(f"The model could not be downloaded ({describe(error)}). Check the internet connection "
                           "and start the server again.") from None
    print()
    if digest.hexdigest() != model["sha256"]:
        tmp.unlink(missing_ok=True)
        raise BackendError("The model download was incomplete or changed (checksum mismatch). Start the server again.")
    tmp.replace(path)
    return path


def describe(error: BaseException) -> str:
    """A short reason for a failed request: Ollama's own error text when it sent one."""
    if isinstance(error, urllib.error.HTTPError):
        try:
            return json.loads(error.read()).get("error") or str(error)
        except (ValueError, OSError, AttributeError):
            return str(error)
    return str(getattr(error, "reason", None) or error)


def load_model(path: Path, threads: int, model: dict):
    from llama_cpp import Llama  # imported here so the logic above can be tested without it

    llm = Llama(model_path=str(path), n_ctx=N_CTX, n_threads=threads, n_gpu_layers=-1, verbose=False)

    def generate(text: str, max_tokens: int, repeat_penalty: float, context: dict | None = None) -> str:
        # Tokenized here so the prompt's control tokens count as such and BOS comes first.
        tokens = llm.tokenize(build_prompt(model, text, context).encode(), add_bos=True, special=True)
        out = llm.create_completion(tokens, max_tokens=max_tokens, temperature=0, repeat_penalty=repeat_penalty,
                                    stop=model["stop"])
        return out["choices"][0]["text"]

    import llama_cpp
    generate.device = lambda: "graphics card" if llama_cpp.llama_supports_gpu_offload() else "processor (CPU)"
    return generate


def llamacpp_installed() -> bool:
    return importlib.util.find_spec("llama_cpp") is not None  # found without importing it: importing can crash


def probe(path: str, threads: int, model: dict) -> None:
    """Run by llamacpp_problem in a child process: start llama.cpp and, given a model, translate one word."""
    if os.name == "nt":  # a crash must just end this process, not open a "Python has stopped working" box
        import ctypes
        ctypes.windll.kernel32.SetErrorMode(0x0001 | 0x0002)  # SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX
    import llama_cpp
    llama_cpp.llama_backend_init()
    if path:
        load_model(Path(path), threads, model)("こんにちは", 8, 1.0)


# Exit status of a program that used an instruction this CPU lacks: Windows STATUS_ILLEGAL_INSTRUCTION, POSIX SIGILL.
ILLEGAL_INSTRUCTION = (0xC000001D, -4)


def llamacpp_problem(path: Path | None, threads: int, timeout: int = 300, model: str = DEFAULT_MODEL) -> str | None:
    """Try llama.cpp in a child process, so that a package built for another CPU crashes the child and not
    this server. Without a model it only starts llama.cpp (no download needed). None means it works."""
    command = [sys.executable, str(Path(__file__).resolve()), "--probe", str(path or ""), "--threads", str(threads),
               "--model", model]
    try:
        done = subprocess.run(command, capture_output=True, encoding="utf-8", errors="replace", timeout=timeout)
    except subprocess.TimeoutExpired:
        return f"no answer within {timeout} s"
    except OSError as error:
        return str(error)
    if done.returncode == 0:
        return None
    output = f"{done.stderr}\n{done.stdout}"
    if done.returncode in ILLEGAL_INSTRUCTION or "0xc000001d" in output.lower():
        return "the installed llama.cpp package needs CPU features this processor doesn't have"
    lines = [line.strip() for line in output.splitlines() if line.strip()]
    return lines[-1][:300] if lines else f"exit code {done.returncode}"


def find_ollama() -> str | None:
    """The Ollama program, if installed. An old terminal may not have it on PATH yet, so also look where
    the Windows installer puts it."""
    if found := shutil.which("ollama"):
        return found
    local = os.environ.get("LOCALAPPDATA")
    exe = Path(local, "Programs", "Ollama", "ollama.exe") if local else None
    return str(exe) if exe and exe.is_file() else None


def launch_ollama(ready, wait: float = 30.0):
    """Start an installed Ollama that isn't running. Returns ready()'s answer once it responds, else None."""
    exe = find_ollama()
    if not exe:
        return None
    print("Starting Ollama …", flush=True)
    try:
        subprocess.Popen([exe, "serve"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        return None
    deadline = time.time() + wait
    while time.time() < deadline:
        time.sleep(0.5)
        try:
            return ready()
        except OSError:
            pass
    return None


def ollama_backend(base: str, model: dict = MODELS[DEFAULT_MODEL], pull=True, launch=True):
    """Use Ollama (default http://127.0.0.1:11434); start it if it is installed but stopped. Pulls the model once."""
    base = base.rstrip("/")

    def call(path, body=None, timeout=600):
        req = urllib.request.Request(base + path, json.dumps(body).encode() if body is not None else None,
                                     {"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()

    def tags():
        return json.loads(call("/api/tags", timeout=5))

    try:
        listing = tags()
    except OSError:
        local = base in (OLLAMA_DEFAULT, "http://localhost:11434")
        listing = launch_ollama(tags) if launch and local else None
        if listing is None:
            raise BackendError(f"Ollama is not running at {base}. {INSTALL_OLLAMA}, "
                               "then start this server again.") from None
    names = {m.get("name") for m in listing.get("models", [])} | {m.get("model") for m in listing.get("models", [])}
    name = model["ollama"]
    if name not in names and pull:
        print(f"Downloading {name} into Ollama ({model['bytes'] // 1_000_000} MB, first run only) …", flush=True)
        try:
            call("/api/pull", {"model": name, "stream": False}, timeout=3600)
        except OSError as error:
            raise BackendError(f"Ollama could not download the model ({describe(error)}). Check the internet "
                               "connection; if Ollama is old, update it from https://ollama.com.") from None

    def generate(text: str, max_tokens: int, repeat_penalty: float, context: dict | None = None) -> str:
        out = json.loads(call("/api/generate", {
            "model": name, "prompt": build_prompt(model, text, context), "raw": True, "stream": False,
            "keep_alive": "60m", "options": {"temperature": 0, "repeat_penalty": repeat_penalty, "num_ctx": N_CTX,
                                             "num_predict": max_tokens, "stop": model["stop"]},
        }, timeout=120))
        return out.get("response", "")

    def device():
        """Where Ollama put the loaded model: all in graphics memory, split, or all on the processor."""
        loaded = json.loads(call("/api/ps", timeout=5)).get("models", [])
        info = next((m for m in loaded if name in (m.get("name"), m.get("model"))), None)
        if not info:
            return None
        vram, size = info.get("size_vram", 0), info.get("size", 0) or 1
        return "graphics card" if vram >= 0.9 * size else "processor and graphics card" if vram else "processor (CPU)"

    generate.device = device
    return generate


def choose_backend(args) -> tuple[str, object]:
    """('llama.cpp' or 'Ollama', generate). Auto mode uses llama.cpp if it runs on this PC, else Ollama.
    Raises BackendError with what to do when neither can start."""
    model = MODELS[args.model]
    problem = None
    if args.backend == "llamacpp" or (args.backend == "auto" and llamacpp_installed()):
        if not llamacpp_installed():
            raise BackendError("llama-cpp-python is not installed. Start with --backend auto to use Ollama.")
        if args.backend == "auto":
            print("Checking that llama.cpp runs on this PC …", flush=True)
            problem = llamacpp_problem(None, args.threads, timeout=60, model=args.model)
        if problem is None:
            path = model_path(Path(args.models), model)
            if args.backend == "auto":
                problem = llamacpp_problem(path, args.threads, model=args.model)
        if problem is None:
            print(f"Backend: llama.cpp. Loading {model['name']} with {args.threads} threads …", flush=True)
            try:
                return "llama.cpp", load_model(path, args.threads, model)
            except Exception as error:  # on Windows a crash inside llama.cpp arrives as an OSError
                if args.backend == "llamacpp":
                    raise BackendError(f"llama.cpp could not load the model: {error}") from None
                problem = str(error)
        if args.backend == "llamacpp":
            raise BackendError(f"llama.cpp can't run on this PC ({problem}).")
        print(f"llama.cpp can't run on this PC ({problem}), so Ollama is used instead.", flush=True)
    print(f"Backend: Ollama at {args.ollama_url}", flush=True)
    try:
        return "Ollama", ollama_backend(args.ollama_url, model)
    except BackendError as error:
        raise BackendError(f"llama.cpp can't run on this PC ({problem}). {error}" if problem else str(error)) from None


# ---------------------------------------------------------------- HTTP

def make_handler(state: dict):
    class Handler(BaseHTTPRequestHandler):
        server_version = f"{NAME}/{API_VERSION}"

        def log_message(self, fmt, *args):  # quiet by default
            if state.get("verbose"):
                super().log_message(fmt, *args)

        def _headers(self, status: int, length: int = 0):
            self.send_response(status)
            origin = self.headers.get("Origin", "")
            # Only browser extensions and local pages may call this server.
            if origin.startswith(("chrome-extension://", "http://localhost", "http://127.0.0.1")):
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Headers", "Content-Type")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
                self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(length))
            self.end_headers()

        def _json(self, status: int, body: dict):
            data = json.dumps(body, ensure_ascii=False).encode()
            try:
                self._headers(status, len(data))
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass  # the extension stopped waiting (it moved on to another page); nothing to report

        def do_OPTIONS(self):
            self._headers(204)

        def do_GET(self):
            if self.path.rstrip("/") in ("", "/health"):
                self._json(200, {"ok": True, "name": NAME, "api": API_VERSION, "model": state["model"]["name"],
                                 "context": bool(state["model"].get("context_prompt")),
                                 "ready": state.get("translator") is not None, "backend": state.get("backend"),
                                 "speed": state.get("speed"), "error": state.get("error")})
            else:
                self._json(404, {"error": "not found"})

        def do_POST(self):
            if self.path.rstrip("/") != "/translate":
                return self._json(404, {"error": "not found"})
            translator = state.get("translator")
            if translator is None:
                return self._json(503, {"error": state.get("error") or "model is still loading"})
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length > 256_000:
                    return self._json(413, {"error": "request too large"})
                body = json.loads(self.rfile.read(length) or b"{}")
                items = body.get("items") or []
                glossary = {str(k): str(v) for k, v in (body.get("glossary") or {}).items()}
                if not isinstance(items, list) or len(items) > MAX_ITEMS:
                    return self._json(400, {"error": f"items must be a list of at most {MAX_ITEMS}"})
            except (ValueError, TypeError):
                return self._json(400, {"error": "invalid JSON"})
            start = time.time()
            results = []
            for item in items:
                text = str(item.get("text", ""))[:MAX_CHARS]
                context = item.get("context") if isinstance(item.get("context"), dict) else None
                out = (translator.translate(text, glossary, context) if text.strip()
                       else {"text": "", "ok": False, "reason": "empty"})
                results.append({"id": item.get("id"), **out})
            self._json(200, {"results": results, "ms": round((time.time() - start) * 1000)})

    return Handler


def keep_console_responsive():
    """Windows: clicking into a console window starts a text selection ("QuickEdit") that pauses any program
    printing to it, which looks like the server hanging. Turn that off for this window."""
    if os.name != "nt":
        return
    try:
        import ctypes
        kernel32 = ctypes.windll.kernel32
        handle, mode = kernel32.GetStdHandle(-10), ctypes.c_uint32()  # STD_INPUT_HANDLE
        if kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
            kernel32.SetConsoleMode(handle, (mode.value & ~0x0040) | 0x0080)  # QuickEdit off, extended flags on
    except Exception:
        pass


def speed_check(translator: Translator, generate) -> dict:
    """Translate two short lines: the first loads the model, the second shows the speed a reader will see."""
    translator.translate_one("こんにちは", {})
    started = time.time()
    translator.translate_one("今日はいい天気だね、散歩に行こうか", {})
    seconds = time.time() - started
    try:
        device = generate.device() if hasattr(generate, "device") else None
    except Exception:
        device = None
    return {"seconds_per_bubble": round(seconds, 1), "device": device}


def speed_advice(speed: dict, model_key: str) -> str:
    seconds, device = speed["seconds_per_bubble"], speed.get("device") or "this PC"
    line = f"Speed check: {seconds:.1f} s for a short speech bubble, on the {device}."
    if seconds <= 2.5:
        return line
    tips = ["Chrome's quick translation shows at once; this model's replaces it bubble by bubble."]
    if model_key != "cat":
        tips.append("For about 5x the speed with weaker translations, start with --model cat.")
    if device and "graphics" not in device:
        tips.append("A graphics card (NVIDIA with 4 GB or more) makes it about 10x faster.")
    return line + " That is slow.\n  " + "\n  ".join(tips)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Local translation server for Manga Translator Pro")
    parser.add_argument("--port", type=int, default=int(os.environ.get("MTP_TRANSLATOR_PORT", 8687)))
    parser.add_argument("--threads", type=int, default=max(1, min(8, (os.cpu_count() or 4) - 1)))
    parser.add_argument("--models", default=str(Path(__file__).resolve().parent / "models"))
    parser.add_argument("--model", choices=sorted(MODELS), default=os.environ.get("MTP_TRANSLATOR_MODEL", DEFAULT_MODEL),
                        help="translategemma: better translations (2.5 GB); cat: 5x faster, weaker (528 MB)")
    parser.add_argument("--backend", choices=["auto", "llamacpp", "ollama"], default="auto")
    parser.add_argument("--ollama-url", default=os.environ.get("OLLAMA_HOST_URL", OLLAMA_DEFAULT))
    parser.add_argument("--verbose", action="store_true")
    parser.add_argument("--probe", help=argparse.SUPPRESS)  # internal: see llamacpp_problem
    args = parser.parse_args(argv)
    if args.probe is not None:
        return probe(args.probe, args.threads, MODELS[args.model])

    keep_console_responsive()
    model = MODELS[args.model]
    state = {"translator": None, "backend": None, "speed": None, "error": None, "model": model, "verbose": args.verbose}
    try:
        server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(state))  # localhost only
    except OSError:
        sys.exit(f"Port {args.port} is already in use. The server is probably running in another window already; "
                 "close that one first, or start this one with --port and change the address in the extension.")
    print(f"Manga Translator Pro translation server on http://127.0.0.1:{args.port} · {model['name']}", flush=True)

    def load():
        try:
            backend, generate = choose_backend(args)
        except Exception as error:
            state["error"] = str(error) if isinstance(error, BackendError) else f"{type(error).__name__}: {error}"
            print(f"\nThe translation model could not start. {state['error']}\n"
                  "The extension shows this message too. Press Ctrl+C to stop.", flush=True)
            return
        translator = Translator(generate, model["penalties"])
        try:
            state["speed"] = speed_check(translator, generate)
            print(speed_advice(state["speed"], args.model), flush=True)
        except Exception as error:  # the check is only advice
            print(f"Speed check skipped: {describe(error)}", flush=True)
        state.update(translator=translator, backend=backend)
        print(f"Ready ({backend}). Leave this window open while you read; press Ctrl+C to stop.", flush=True)

    threading.Thread(target=load, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
