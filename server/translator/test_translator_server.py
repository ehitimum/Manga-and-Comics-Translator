import json
import os
import signal
import socket
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import translator_server as ts


class Logic(unittest.TestCase):
    def test_glossary_longest_first(self):
        self.assertEqual(ts.apply_glossary("タケル君とタケ", {"タケ": "Take", "タケル": "Takeru"}), "Takeru君とTake")

    def test_checks(self):
        self.assertIsNone(ts.check("ありがとう", "Thank you."))
        self.assertEqual(ts.check("俺の", "— 私のは…"), "not English")
        self.assertEqual(ts.check("呆れ", ""), "empty")
        loop = "I'm not sure what you mean by " * 5
        self.assertEqual(ts.check("呆れちゃうよねぇ", loop), "repetition")

    def test_clean_removes_name_notes(self):
        self.assertEqual(ts.clean('Takeru-kun went ahead. (Takeru = Takeru)'), "Takeru-kun went ahead.")

    def test_retry_then_reject(self):
        calls = []
        def generate(prompt, max_tokens, penalty):
            calls.append(penalty)
            return "— 私のは…" if penalty < 1.3 else "Mine..."
        t = ts.Translator(generate)
        self.assertEqual(t.translate("——俺の、", {}), {"text": "Mine...", "ok": True})
        self.assertEqual(calls, [1.15, 1.35])
        bad = ts.Translator(lambda *a: "日本語")
        self.assertEqual(bad.translate("テスト", {}), {"text": "", "ok": False, "reason": "not English"})

    def test_cache(self):
        n = []
        t = ts.Translator(lambda *a: n.append(1) or "Hello.")
        t.translate("こんにちは", {}); r = t.translate("こんにちは", {})
        self.assertTrue(r["cached"]); self.assertEqual(len(n), 1)


    def test_model_error_fails_only_that_text(self):
        def generate(*a):
            raise ConnectionRefusedError("Ollama stopped")
        with mock.patch("builtins.print"):
            self.assertEqual(ts.Translator(generate).translate("テスト", {}), {"text": "", "ok": False, "reason": "model error"})


class Http(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.state = {"translator": ts.Translator(lambda prompt, *_: "EN:" + prompt.split("\n\n", 1)[1])}
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), ts.make_handler(cls.state))
        cls.url = f"http://127.0.0.1:{cls.server.server_address[1]}"
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def post(self, body, origin="chrome-extension://abc"):
        req = urllib.request.Request(self.url + "/translate", json.dumps(body).encode(), {"Content-Type": "application/json", "Origin": origin})
        with urllib.request.urlopen(req) as r:
            return json.load(r), r.headers

    def test_health(self):
        with urllib.request.urlopen(self.url + "/health") as r:
            body = json.load(r)
        self.assertTrue(body["ok"]); self.assertEqual(body["name"], "mtp-translator"); self.assertTrue(body["ready"])

    def test_translate_with_glossary_and_cors(self):
        body, headers = self.post({"items": [{"id": "a", "text": "タケル君"}, {"id": "b", "text": " "}], "glossary": {"タケル": "Takeru"}})
        self.assertEqual(body["results"][0], {"id": "a", "text": "", "ok": False, "reason": "not English"})
        self.assertFalse(body["results"][1]["ok"])
        self.assertEqual(headers["Access-Control-Allow-Origin"], "chrome-extension://abc")

    def test_other_origins_get_no_cors(self):
        _, headers = self.post({"items": []}, origin="https://evil.example")
        self.assertIsNone(headers.get("Access-Control-Allow-Origin"))

    def test_bad_requests(self):
        req = urllib.request.Request(self.url + "/translate", b"{bad", {"Content-Type": "application/json"})
        with self.assertRaises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(req)
        self.assertEqual(e.exception.code, 400)


class LoadFailure(unittest.TestCase):
    """When the model can't start, /health and /translate say why instead of 'still loading' forever."""

    def test_error_is_reported(self):
        state = {"translator": None, "error": "Ollama is not running at http://127.0.0.1:11434."}
        server = ThreadingHTTPServer(("127.0.0.1", 0), ts.make_handler(state))
        url = f"http://127.0.0.1:{server.server_address[1]}"
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with urllib.request.urlopen(url + "/health") as r:
                body = json.load(r)
            self.assertFalse(body["ready"]); self.assertEqual(body["error"], state["error"])
            with self.assertRaises(urllib.error.HTTPError) as e:
                urllib.request.urlopen(urllib.request.Request(url + "/translate", b'{"items": []}'))
            self.assertEqual(e.exception.code, 503)
            self.assertEqual(json.load(e.exception)["error"], state["error"])
        finally:
            server.shutdown(); server.server_close()


def fake_llamacpp(directory: str, body: str):
    package = Path(directory, "llama_cpp"); package.mkdir()
    (package / "__init__.py").write_text(body)


class Backends(unittest.TestCase):
    """llama.cpp is checked in a child process; when it can't run, Ollama is used."""

    def probe_with(self, body, model=None):
        with tempfile.TemporaryDirectory() as d:
            fake_llamacpp(d, body)
            with mock.patch.dict(os.environ, {"PYTHONPATH": d}):
                return ts.llamacpp_problem(model, 1, timeout=60)

    @unittest.skipUnless(hasattr(signal, "SIGILL") and os.name != "nt", "POSIX signals")
    def test_probe_survives_illegal_instruction(self):
        crash = "import os, signal\ndef llama_backend_init(): os.kill(os.getpid(), signal.SIGILL)\n"
        self.assertIn("CPU features", self.probe_with(crash))

    def test_probe_reports_windows_crash(self):
        body = 'def llama_backend_init(): raise OSError("[WinError -1073741795] Windows Error 0xc000001d")\n'
        self.assertIn("CPU features", self.probe_with(body))

    def test_probe_passes_working_llamacpp(self):
        body = ("def llama_backend_init(): pass\n"
                "class Llama:\n"
                "    def __init__(self, **k): pass\n"
                "    def create_chat_completion(self, **k): return {'choices': [{'message': {'content': 'Hello.'}}]}\n")
        self.assertIsNone(self.probe_with(body))
        self.assertIsNone(self.probe_with(body, model=Path("model.gguf")))

    def args(self, backend="auto"):
        return SimpleNamespace(backend=backend, threads=1, models="unused", ollama_url=ts.OLLAMA_DEFAULT)

    def test_auto_falls_back_to_ollama(self):
        with mock.patch.object(ts, "llamacpp_installed", return_value=True), \
             mock.patch.object(ts, "llamacpp_problem", return_value="CPU features") as checked, \
             mock.patch.object(ts, "model_path") as download, \
             mock.patch.object(ts, "ollama_backend", return_value="generate") as ollama, \
             mock.patch("builtins.print"):
            self.assertEqual(ts.choose_backend(self.args()), ("Ollama", "generate"))
        checked.assert_called_once_with(None, 1, timeout=60)
        download.assert_not_called()  # a llama.cpp that can't start doesn't cost a 528 MB download
        ollama.assert_called_once_with(ts.OLLAMA_DEFAULT)

    def test_auto_falls_back_when_loading_raises(self):
        with mock.patch.object(ts, "llamacpp_installed", return_value=True), \
             mock.patch.object(ts, "llamacpp_problem", return_value=None), \
             mock.patch.object(ts, "model_path", return_value=Path("m.gguf")), \
             mock.patch.object(ts, "load_model", side_effect=OSError("Windows Error 0xc000001d")), \
             mock.patch.object(ts, "ollama_backend", return_value="generate"), \
             mock.patch("builtins.print"):
            self.assertEqual(ts.choose_backend(self.args()), ("Ollama", "generate"))

    def test_neither_backend_explains_both(self):
        with mock.patch.object(ts, "llamacpp_installed", return_value=True), \
             mock.patch.object(ts, "llamacpp_problem", return_value="CPU features"), \
             mock.patch.object(ts, "ollama_backend", side_effect=ts.BackendError("Ollama is not running.")), \
             mock.patch("builtins.print"):
            with self.assertRaises(ts.BackendError) as e:
                ts.choose_backend(self.args())
        self.assertIn("llama.cpp can't run on this PC (CPU features)", str(e.exception))
        self.assertIn("Ollama is not running.", str(e.exception))

    def test_explicit_llamacpp_does_not_switch(self):
        with mock.patch.object(ts, "llamacpp_installed", return_value=False):
            with self.assertRaises(ts.BackendError):
                ts.choose_backend(self.args("llamacpp"))

    def test_ollama_not_running(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
        with self.assertRaises(ts.BackendError) as e:
            ts.ollama_backend(f"http://127.0.0.1:{port}", launch=False)
        self.assertIn("https://ollama.com", str(e.exception))


class FakeOllama(unittest.TestCase):
    """The Ollama backend: pulls a missing model once, then sends the raw CAT prompt with our options."""

    def test_pull_and_generate(self):
        from http.server import BaseHTTPRequestHandler
        seen = []

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def _send(self, body):
                data = json.dumps(body).encode()
                self.send_response(200); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
            def do_GET(self):
                self._send({"models": [{"name": "other:latest"}]})
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                seen.append((self.path, body))
                self._send({"status": "success"} if self.path == "/api/pull" else {"response": " Hello. "})

        srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            gen = ts.ollama_backend(f"http://127.0.0.1:{srv.server_address[1]}")
            self.assertEqual(gen(ts.PROMPT.format(text="こんにちは"), 40, 1.15), " Hello. ")
        finally:
            srv.shutdown()
        self.assertEqual(seen[0][0], "/api/pull")
        path, body = seen[1]
        self.assertEqual(path, "/api/generate")
        self.assertTrue(body["raw"])
        self.assertEqual(body["prompt"], "<|user|>Translate the following Japanese text into English.\n\nこんにちは</s><|assistant|>")
        self.assertEqual(body["options"]["stop"], ["</s>"])
        self.assertEqual(body["options"]["num_predict"], 40)


if __name__ == "__main__":
    unittest.main()
