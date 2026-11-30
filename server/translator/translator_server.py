"""
Manga Translator Pro — local translation server (CAT-Translate-0.8B, MIT licence).

The Chrome extension reads the Japanese text; this server only translates it. It runs a small,
translation-only model with llama.cpp on your own PC, so nothing leaves the machine.

    python translator_server.py            # http://127.0.0.1:8687
    python translator_server.py --port 9000 --threads 8

First start downloads the model (528 MB) from a pinned Hugging Face revision and checks its SHA-256.

Backends (chosen automatically):
    llama.cpp  — if the llama-cpp-python package is installed (fastest to set up on macOS/Linux).
    Ollama     — otherwise; install Ollama (https://ollama.com). The server pulls the model into Ollama
                 and sends it the model's exact prompt format, so no Ollama settings are needed.

API
    GET  /health      -> {"ok": true, "name": "mtp-translator", "model": "...", "ready": bool}
    POST /translate   {"items": [{"id": "1", "text": "..."}], "glossary": {"タケル": "Takeru"}}
                      -> {"results": [{"id": "1", "text": "...", "ok": true}], "ms": 123}
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import threading
import time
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
            with self.lock:
                english = clean(self.generate(PROMPT.format(text=source), max_tokens_for(source), penalty))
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
    with urllib.request.urlopen(MODEL["url"], timeout=60) as response, open(tmp, "wb") as out:
        done = 0
        while chunk := response.read(1 << 20):
            out.write(chunk)
            digest.update(chunk)
            done += len(chunk)
            print(f"\r  {done * 100 // MODEL['bytes']:3d}%", end="", flush=True)
    print()
    if digest.hexdigest() != MODEL["sha256"]:
        tmp.unlink(missing_ok=True)
        sys.exit("Model download was incomplete or changed (checksum mismatch). Run again.")
    tmp.replace(path)
    return path


def load_model(path: Path, threads: int):
    from llama_cpp import Llama  # imported here so the logic above can be tested without it

    llm = Llama(model_path=str(path), n_ctx=2048, n_threads=threads, n_gpu_layers=-1, verbose=False)

    def generate(prompt: str, max_tokens: int, repeat_penalty: float) -> str:
        out = llm.create_chat_completion(messages=[{"role": "user", "content": prompt}], temperature=0,
                                         repeat_penalty=repeat_penalty, max_tokens=max_tokens)
        return out["choices"][0]["message"]["content"]

    return generate


def ollama_backend(base: str, model: str = OLLAMA_MODEL, pull=True):
    """Use a running Ollama (default http://127.0.0.1:11434). Pulls the model the first time."""
    base = base.rstrip("/")

    def call(path, body=None, timeout=600):
        req = urllib.request.Request(base + path, json.dumps(body).encode() if body is not None else None,
                                     {"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()

    try:
        tags = json.loads(call("/api/tags", timeout=5))
    except OSError:
        sys.exit(f"Ollama is not running at {base}. Install it from https://ollama.com (or install llama-cpp-python).")
    names = {m.get("name") for m in tags.get("models", [])} | {m.get("model") for m in tags.get("models", [])}
    if model not in names and pull:
        print(f"Downloading {model} into Ollama (about 530 MB, first run only) …", flush=True)
        call("/api/pull", {"model": model, "stream": False}, timeout=3600)

    def generate(prompt: str, max_tokens: int, repeat_penalty: float) -> str:
        out = json.loads(call("/api/generate", {
            "model": model, "prompt": raw_prompt(prompt), "raw": True, "stream": False, "keep_alive": "30m",
            "options": {"temperature": 0, "repeat_penalty": repeat_penalty, "num_predict": max_tokens, "stop": ["</s>"]},
        }, timeout=120))
        return out.get("response", "")

    return generate


def choose_backend(args):
    if args.backend in ("auto", "llamacpp"):
        try:
            import llama_cpp  # noqa: F401
            print("Backend: llama.cpp", flush=True)
            path = model_path(Path(args.models))
            print(f"Loading {MODEL['name']} with {args.threads} threads …", flush=True)
            return load_model(path, args.threads)
        except ImportError:
            if args.backend == "llamacpp":
                sys.exit("llama-cpp-python is not installed.")
    print(f"Backend: Ollama at {args.ollama_url}", flush=True)
    return ollama_backend(args.ollama_url)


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
                                 "ready": state.get("translator") is not None})
            else:
                self._json(404, {"error": "not found"})

        def do_POST(self):
            if self.path.rstrip("/") != "/translate":
                return self._json(404, {"error": "not found"})
            translator = state.get("translator")
            if translator is None:
                return self._json(503, {"error": "model is still loading"})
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
    parser.add_argument("--ollama-url", default=os.environ.get("OLLAMA_HOST_URL", "http://127.0.0.1:11434"))
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args(argv)

    state = {"translator": None, "verbose": args.verbose}
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(state))  # localhost only
    print(f"Manga Translator Pro translation server on http://127.0.0.1:{args.port}", flush=True)

    def load():
        state["translator"] = Translator(choose_backend(args))
        print("Ready. Leave this window open while you read; press Ctrl+C to stop.", flush=True)

    threading.Thread(target=load, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
