"""
Manga Translator Pro — local translation server (CAT-Translate-0.8B, MIT licence).

The Chrome extension reads the Japanese text; this server only translates it. It runs a small,
translation-only model with llama.cpp on your own PC, so nothing leaves the machine.

    python translator_server.py            # http://127.0.0.1:8687
    python translator_server.py --port 9000 --threads 8

First start downloads the model (528 MB) from a pinned Hugging Face revision and checks its SHA-256.

Backends (chosen automatically):
    llama.cpp  — if the llama-cpp-python package is installed and runs on this CPU. That is checked in a
                 separate process first, because a package built for another CPU crashes when it starts.
    Ollama     — otherwise; install Ollama (https://ollama.com). The server starts Ollama if it is installed
                 but not running, pulls the model into it, and sends it the model's exact prompt format,
                 so no Ollama settings are needed.

API
    GET  /health      -> {"ok": true, "name": "mtp-translator", "model": "...", "ready": bool,
                          "backend": "llama.cpp" | "Ollama" | null, "error": "why the model could not start" | null}
    POST /translate   {"items": [{"id": "1", "text": "..."}], "glossary": {"タケル": "Takeru"}}
                      -> {"results": [{"id": "1", "text": "...", "ok": true}], "ms": 123}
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
API_VERSION = 1
MODEL = {
    "name": "CAT-Translate-0.8B (Q4_K_M)",
    "url": "https://huggingface.co/mmnga-o/CAT-Translate-0.8b-gguf/resolve/"
           "c770a1944b55223ccbe766c770882c30c9866445/CAT-Translate-0.8b-Q4_K_M.gguf",
    "sha256": "4218077dd3189e2037b8535c1135d9365c4231861ae7d88a56dc5538468a1bc2",
    "bytes": 528204736,
    "file": "CAT-Translate-0.8b-Q4_K_M.gguf",
}
PROMPT = "Translate the following Japanese text into English.\n\n{text}"
OLLAMA_MODEL = "hf.co/mmnga-o/CAT-Translate-0.8b-gguf:Q4_K_M"
OLLAMA_DEFAULT = "http://127.0.0.1:11434"
INSTALL_OLLAMA = "Install it from https://ollama.com (on Windows you can also run: winget install Ollama.Ollama)"


class BackendError(RuntimeError):
    """The model could not be started. The message says what to do; /health passes it to the extension."""


def raw_prompt(user: str) -> str:
    """CAT-Translate's chat template (Sarashina 2.2) for one user turn; verified identical to llama.cpp's."""
    return f"<|user|>{user}</s><|assistant|>"
MAX_ITEMS, MAX_CHARS = 64, 600

JAPANESE = re.compile(r"[぀-ヿ一-鿿]")


# ---------------------------------------------------------------- translation logic (no model needed)

def apply_glossary(text: str, glossary: dict[str, str]) -> str:
    """Write known names in Latin letters into the Japanese; the model copies them through unchanged."""
    for ja in sorted(glossary, key=len, reverse=True):
        en = glossary[ja]
        if ja and en:
            text = text.replace(ja, en)
    return text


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
    if looks_repetitive(english):
        return "repetition"
    if len(english) > 12 * max(1, len(source)) + 40:
        return "too long"
    return None


def clean(english: str) -> str:
    english = english.strip().strip('"').strip()
    english = re.sub(r"\s*\((?:[^()]*=[^()]*)\)\s*$", "", english)  # stray "(name = name)" notes
    return re.sub(r"\s{2,}", " ", english)


class Translator:
    """Wraps a llama.cpp model; `generate(prompt_text, max_tokens, repeat_penalty) -> str` is swappable for tests."""

    def __init__(self, generate):
        self.generate = generate
        self.cache: dict[tuple, str] = {}
        self.lock = threading.Lock()

    def translate(self, text: str, glossary: dict[str, str]) -> dict:
        source = apply_glossary(text.strip(), glossary)
        key = (source,)
        if key in self.cache:
            return {"text": self.cache[key], "ok": True, "cached": True}
        reason = "empty"
        for penalty in (1.15, 1.35):  # second try pushes harder against loops
            try:
                with self.lock:
                    english = clean(self.generate(PROMPT.format(text=source), max_tokens_for(source), penalty))
            except Exception as error:  # e.g. Ollama was closed: fail this text, keep serving the rest
                print(f"Translation failed: {describe(error)}", flush=True)
                return {"text": "", "ok": False, "reason": "model error"}
            reason = check(source, english)
            if reason is None:
                self.cache[key] = english
                return {"text": english, "ok": True}
        return {"text": "", "ok": False, "reason": reason}


# ---------------------------------------------------------------- model download and loading

def model_path(directory: Path) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / MODEL["file"]
    if path.exists() and path.stat().st_size == MODEL["bytes"]:
        return path
    tmp = path.with_suffix(".part")
    print(f"Downloading {MODEL['name']} ({MODEL['bytes'] // 1_000_000} MB) …", flush=True)
    digest = hashlib.sha256()
    try:
        with urllib.request.urlopen(MODEL["url"], timeout=60) as response, open(tmp, "wb") as out:
            done = 0
            while chunk := response.read(1 << 20):
                out.write(chunk)
                digest.update(chunk)
                done += len(chunk)
                print(f"\r  {done * 100 // MODEL['bytes']:3d}%", end="", flush=True)
    except OSError as error:
        raise BackendError(f"The model could not be downloaded ({describe(error)}). Check the internet connection "
                           "and start the server again.") from None
    print()
    if digest.hexdigest() != MODEL["sha256"]:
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


def load_model(path: Path, threads: int):
    from llama_cpp import Llama  # imported here so the logic above can be tested without it

    llm = Llama(model_path=str(path), n_ctx=2048, n_threads=threads, n_gpu_layers=-1, verbose=False)

    def generate(prompt: str, max_tokens: int, repeat_penalty: float) -> str:
        out = llm.create_chat_completion(messages=[{"role": "user", "content": prompt}], temperature=0,
                                         repeat_penalty=repeat_penalty, max_tokens=max_tokens)
        return out["choices"][0]["message"]["content"]

    return generate


def llamacpp_installed() -> bool:
    return importlib.util.find_spec("llama_cpp") is not None  # found without importing it: importing can crash


def probe(path: str, threads: int) -> None:
    """Run by llamacpp_problem in a child process: start llama.cpp and, given a model, translate one word."""
    if os.name == "nt":  # a crash must just end this process, not open a "Python has stopped working" box
        import ctypes
        ctypes.windll.kernel32.SetErrorMode(0x0001 | 0x0002)  # SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX
    import llama_cpp
    llama_cpp.llama_backend_init()
    if path:
        load_model(Path(path), threads)(PROMPT.format(text="こんにちは"), 8, 1.15)


# Exit status of a program that used an instruction this CPU lacks: Windows STATUS_ILLEGAL_INSTRUCTION, POSIX SIGILL.
ILLEGAL_INSTRUCTION = (0xC000001D, -4)


def llamacpp_problem(path: Path | None, threads: int, timeout: int = 300) -> str | None:
    """Try llama.cpp in a child process, so that a package built for another CPU crashes the child and not
    this server. Without a model it only starts llama.cpp (no download needed). None means it works."""
    command = [sys.executable, str(Path(__file__).resolve()), "--probe", str(path or ""), "--threads", str(threads)]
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


def ollama_backend(base: str, model: str = OLLAMA_MODEL, pull=True, launch=True):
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
    if model not in names and pull:
        print(f"Downloading {model} into Ollama (about 530 MB, first run only) …", flush=True)
        try:
            call("/api/pull", {"model": model, "stream": False}, timeout=3600)
        except OSError as error:
            raise BackendError(f"Ollama could not download the model ({describe(error)}). Check the internet "
                               "connection; if Ollama is old, update it from https://ollama.com.") from None

    def generate(prompt: str, max_tokens: int, repeat_penalty: float) -> str:
        out = json.loads(call("/api/generate", {
            "model": model, "prompt": raw_prompt(prompt), "raw": True, "stream": False, "keep_alive": "30m",
            "options": {"temperature": 0, "repeat_penalty": repeat_penalty, "num_predict": max_tokens, "stop": ["</s>"]},
        }, timeout=120))
        return out.get("response", "")

    return generate


def choose_backend(args) -> tuple[str, object]:
    """('llama.cpp' or 'Ollama', generate). Auto mode uses llama.cpp if it runs on this PC, else Ollama.
    Raises BackendError with what to do when neither can start."""
    problem = None
    if args.backend == "llamacpp" or (args.backend == "auto" and llamacpp_installed()):
        if not llamacpp_installed():
            raise BackendError("llama-cpp-python is not installed. Start with --backend auto to use Ollama.")
        if args.backend == "auto":
            print("Checking that llama.cpp runs on this PC …", flush=True)
            problem = llamacpp_problem(None, args.threads, timeout=60)
        if problem is None:
            path = model_path(Path(args.models))
            if args.backend == "auto":
                problem = llamacpp_problem(path, args.threads)
        if problem is None:
            print(f"Backend: llama.cpp. Loading {MODEL['name']} with {args.threads} threads …", flush=True)
            try:
                return "llama.cpp", load_model(path, args.threads)
            except Exception as error:  # on Windows a crash inside llama.cpp arrives as an OSError
                if args.backend == "llamacpp":
                    raise BackendError(f"llama.cpp could not load the model: {error}") from None
                problem = str(error)
        if args.backend == "llamacpp":
            raise BackendError(f"llama.cpp can't run on this PC ({problem}).")
        print(f"llama.cpp can't run on this PC ({problem}), so Ollama is used instead.", flush=True)
    print(f"Backend: Ollama at {args.ollama_url}", flush=True)
    try:
        return "Ollama", ollama_backend(args.ollama_url)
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
            self._headers(status, len(data))
            self.wfile.write(data)

        def do_OPTIONS(self):
            self._headers(204)

        def do_GET(self):
            if self.path.rstrip("/") in ("", "/health"):
                self._json(200, {"ok": True, "name": NAME, "api": API_VERSION, "model": MODEL["name"],
                                 "ready": state.get("translator") is not None,
                                 "backend": state.get("backend"), "error": state.get("error")})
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
                out = translator.translate(text, glossary) if text.strip() else {"text": "", "ok": False, "reason": "empty"}
                results.append({"id": item.get("id"), **out})
            self._json(200, {"results": results, "ms": round((time.time() - start) * 1000)})

    return Handler


def main(argv=None):
    parser = argparse.ArgumentParser(description="Local translation server for Manga Translator Pro")
    parser.add_argument("--port", type=int, default=int(os.environ.get("MTP_TRANSLATOR_PORT", 8687)))
    parser.add_argument("--threads", type=int, default=max(1, min(8, (os.cpu_count() or 4) - 1)))
    parser.add_argument("--models", default=str(Path(__file__).resolve().parent / "models"))
    parser.add_argument("--backend", choices=["auto", "llamacpp", "ollama"], default="auto")
    parser.add_argument("--ollama-url", default=os.environ.get("OLLAMA_HOST_URL", OLLAMA_DEFAULT))
    parser.add_argument("--verbose", action="store_true")
    parser.add_argument("--probe", help=argparse.SUPPRESS)  # internal: see llamacpp_problem
    args = parser.parse_args(argv)
    if args.probe is not None:
        return probe(args.probe, args.threads)

    state = {"translator": None, "backend": None, "error": None, "verbose": args.verbose}
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(state))  # localhost only
    print(f"Manga Translator Pro translation server on http://127.0.0.1:{args.port}", flush=True)

    def load():
        try:
            backend, generate = choose_backend(args)
        except Exception as error:
            state["error"] = str(error) if isinstance(error, BackendError) else f"{type(error).__name__}: {error}"
            print(f"\nThe translation model could not start. {state['error']}\n"
                  "The extension shows this message too. Press Ctrl+C to stop.", flush=True)
            return
        state.update(translator=Translator(generate), backend=backend)
        print(f"Ready ({backend}). Leave this window open while you read; press Ctrl+C to stop.", flush=True)

    threading.Thread(target=load, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
