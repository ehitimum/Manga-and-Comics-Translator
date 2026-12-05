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

    def test_clean_keeps_one_line_per_bubble(self):
        self.assertEqual(ts.clean(' "Because of my brother,"\n\n My  life began. \n'), "Because of my brother,\nMy life began.")

    def test_replies_about_the_task_are_rejected(self):
        self.assertEqual(ts.check("ッ", "Translate the following Japanese text into English."), "not a translation")
        self.assertEqual(ts.check("ﾛｸ口", "I can't understand this text."), "not a translation")
        self.assertEqual(ts.check("え", "Please provide the text."), "not a translation")
        self.assertIsNone(ts.check("ごめん、できない", "I'm sorry, I can't."))  # ordinary dialogue passes
        self.assertIsNone(ts.check("日本語で話して", "Speak in Japanese."))  # the Japanese is about Japanese

    def test_lines_map_one_to_one(self):
        seen = []
        def generate(text, *_):
            seen.append(text)
            return '"Because of my brother,"\n“my life began.”'
        self.assertEqual(ts.Translator(generate).translate("お兄ちゃんのせいで\n人生が始まった", {})["text"], "Because of my brother,\nmy life began.")
        self.assertEqual(seen, ["「お兄ちゃんのせいで」\n「人生が始まった」"])  # one quoted line per bubble

    def test_merged_lines_are_translated_one_by_one(self):
        seen = []
        def generate(text, *_):
            seen.append(text)
            return {"「やっぱりお前は」\n「バカだな」": "You're really an idiot.", "やっぱりお前は": "As I thought, you're", "バカだな": "an idiot."}[text]
        out = ts.Translator(generate).translate("やっぱりお前は\nバカだな", {})
        self.assertEqual(out, {"text": "As I thought, you're\nan idiot.", "ok": True})
        self.assertEqual(seen, ["「やっぱりお前は」\n「バカだな」", "やっぱりお前は", "バカだな"])

    def test_failed_line_stays_in_place(self):
        def generate(text, *_):
            return {"ッ": "Translate the following Japanese text into English.", "待って": "Wait!"}.get(text, "Huh")
        out = ts.Translator(generate).translate("ッ\n待って", {})
        self.assertEqual(out["text"], "\nWait!")  # bubble 1 empty (keeps the quick translation), bubble 2 filled

    def test_retry_then_reject(self):
        calls = []
        def generate(text, max_tokens, penalty):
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


    def test_no_retry_where_a_penalty_cannot_help(self):
        calls = []
        t = ts.Translator(lambda text, n, penalty: calls.append(penalty) or "Translate the following Japanese text into English.")
        self.assertEqual(t.translate("ッ", {})["reason"], "not a translation")
        self.assertEqual(calls, [1.15])  # one generation, not two: slow PCs can't afford a pointless retry

    def test_speed_check_and_advice(self):
        def generate(text, *_):
            return "Hello."
        generate.device = lambda: "processor (CPU)"
        speed = ts.speed_check(ts.Translator(generate), generate)
        self.assertEqual(speed["device"], "processor (CPU)")
        self.assertLess(speed["seconds_per_bubble"], 1)
        self.assertTrue(ts.speed_advice(speed, "translategemma").startswith("Speed check: 0.0 s for a short speech bubble, on the processor (CPU)."))
        slow = ts.speed_advice({"seconds_per_bubble": 6.0, "device": "processor (CPU)"}, "translategemma")
        self.assertIn("--model cat", slow); self.assertIn("graphics card", slow)
        self.assertNotIn("--model cat", ts.speed_advice({"seconds_per_bubble": 6.0, "device": "graphics card"}, "cat"))

    def test_context_reaches_the_model_as_hints(self):
        seen = []
        def generate(text, max_tokens, penalty, context=None):
            seen.append((text, context))
            return "Me too."
        out = ts.Translator(generate).translate("オレもさ", {"タケル": "Takeru"},
                                                {"before": ["a", "b", "c", "タケル、24時間ここにいるよ"], "after": ["3時間しか寝てねえ", "", 5]})
        self.assertEqual(out, {"text": "Me too.", "ok": True})
        # the nearest three lines on each side, names written in, blanks and non-text dropped
        self.assertEqual(seen, [("オレもさ", {"before": ["b", "c", "Takeru、24時間ここにいるよ"], "after": ["3時間しか寝てねえ"]})])

    def test_context_prompt_only_for_models_that_have_one(self):
        context = {"before": ["きのうの朝からここにいるよ"], "after": []}
        gemma = ts.build_prompt(ts.MODELS["translategemma"], "オレもさ", context)
        self.assertIn("「きのうの朝からここにいるよ」", gemma)
        self.assertIn("context only, do not translate", gemma)
        self.assertTrue(gemma.endswith("オレもさ<end_of_turn>\n<start_of_turn>model\n"))
        self.assertEqual(ts.build_prompt(ts.MODELS["cat"], "オレもさ", context), ts.build_prompt(ts.MODELS["cat"], "オレもさ"))
        self.assertEqual(ts.build_prompt(ts.MODELS["translategemma"], "オレもさ"), ts.GEMMA_PROMPT.format(text="オレもさ"))

    def test_an_answer_that_takes_in_the_context_falls_back_to_plain(self):
        calls = []
        def generate(text, max_tokens, penalty, context=None):
            calls.append(context is not None)
            return "I've been here 24 hours.\nMe too.\nI slept 3 hours." if context else "Me too."
        t = ts.Translator(generate)
        self.assertEqual(t.translate("オレもさ", {}, {"before": ["24時間ここにいる"], "after": ["3時間しか寝てねえ"]}), {"text": "Me too.", "ok": True})
        self.assertEqual(calls, [True, False])

    def test_context_answers_are_cached_per_context(self):
        n = []
        t = ts.Translator(lambda text, m, p, context=None: n.append(1) or "OK.")
        one, two = {"before": ["前"], "after": []}, {"before": ["別"], "after": []}
        t.translate("はい", {}, one); t.translate("はい", {}, one); t.translate("はい", {}, two)
        self.assertEqual(len(n), 2)

    def test_model_error_fails_only_that_text(self):
        def generate(*a):
            raise ConnectionRefusedError("Ollama stopped")
        with mock.patch("builtins.print"):
            self.assertEqual(ts.Translator(generate).translate("テスト", {}), {"text": "", "ok": False, "reason": "model error"})


class Http(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.state = {"translator": ts.Translator(lambda text, *_: "EN:" + text), "model": ts.MODELS["translategemma"]}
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
        self.assertIn("speed", body)

    def test_translate_with_glossary_and_cors(self):
        body, headers = self.post({"items": [{"id": "a", "text": "タケル君"}, {"id": "b", "text": " "}], "glossary": {"タケル": "Takeru"}})
        self.assertEqual(body["results"][0], {"id": "a", "text": "", "ok": False, "reason": "not English"})
        self.assertFalse(body["results"][1]["ok"])
        self.assertEqual(headers["Access-Control-Allow-Origin"], "chrome-extension://abc")

    def test_context_is_passed_through_and_reported(self):
        body, _ = self.post({"items": [{"id": "a", "text": "オレもさ", "context": {"before": ["前の行"], "after": "not a list"}}]})
        self.assertEqual(body["results"][0]["ok"], False)  # the fake model echoes Japanese; the request itself is accepted
        with urllib.request.urlopen(self.url + "/health") as r:
            health = json.load(r)
        self.assertEqual(health["api"], 3); self.assertTrue(health["context"])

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
        state = {"translator": None, "model": ts.MODELS["cat"], "error": "Ollama is not running at http://127.0.0.1:11434."}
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
                "    def tokenize(self, data, add_bos, special): assert b'<start_of_turn>' in data; return [2, 3]\n"
                "    def create_completion(self, tokens, **k): return {'choices': [{'text': 'Hello.'}]}\n")
        self.assertIsNone(self.probe_with(body))
        self.assertIsNone(self.probe_with(body, model=Path("model.gguf")))

    def args(self, backend="auto"):
        return SimpleNamespace(backend=backend, threads=1, models="unused", ollama_url=ts.OLLAMA_DEFAULT, model="translategemma")

    def test_auto_falls_back_to_ollama(self):
        with mock.patch.object(ts, "llamacpp_installed", return_value=True), \
             mock.patch.object(ts, "llamacpp_problem", return_value="CPU features") as checked, \
             mock.patch.object(ts, "model_path") as download, \
             mock.patch.object(ts, "ollama_backend", return_value="generate") as ollama, \
             mock.patch("builtins.print"):
            self.assertEqual(ts.choose_backend(self.args()), ("Ollama", "generate"))
        checked.assert_called_once_with(None, 1, timeout=60, model="translategemma")
        download.assert_not_called()  # a llama.cpp that can't start doesn't cost a 528 MB download
        ollama.assert_called_once_with(ts.OLLAMA_DEFAULT, ts.MODELS["translategemma"])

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
                if self.path == "/api/ps":
                    return self._send({"models": [{"name": "hf.co/bullerwins/translategemma-4b-it-GGUF:Q4_K_M", "size": 3000, "size_vram": 0}]})
                self._send({"models": [{"name": "other:latest"}]})
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                seen.append((self.path, body))
                self._send({"status": "success"} if self.path == "/api/pull" else {"response": " Hello. "})

        srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{srv.server_address[1]}"
        try:
            gen = ts.ollama_backend(url, ts.MODELS["cat"])
            self.assertEqual(gen("こんにちは", 40, 1.15), " Hello. ")
            gemma_generate = ts.ollama_backend(url)  # default: TranslateGemma
            gemma_generate("こんにちは", 40, 1.0)
            self.assertEqual(gemma_generate.device(), "processor (CPU)")
        finally:
            srv.shutdown()
        self.assertEqual(seen[0], ("/api/pull", {"model": "hf.co/mmnga-o/CAT-Translate-0.8b-gguf:Q4_K_M", "stream": False}))
        path, body = seen[1]
        self.assertEqual(path, "/api/generate")
        self.assertTrue(body["raw"])
        self.assertEqual(body["prompt"], "<|user|>Translate the following Japanese text into English.\n\nこんにちは</s><|assistant|>")
        self.assertEqual(body["options"]["stop"], ["</s>"])
        self.assertEqual(body["options"]["num_predict"], 40)
        self.assertEqual(seen[2][1]["model"], "hf.co/bullerwins/translategemma-4b-it-GGUF:Q4_K_M")
        gemma = seen[3][1]
        self.assertEqual(gemma["model"], "hf.co/bullerwins/translategemma-4b-it-GGUF:Q4_K_M")
        self.assertTrue(gemma["prompt"].startswith("<start_of_turn>user\nYou are a professional Japanese (ja) to English (en) translator."))
        self.assertTrue(gemma["prompt"].endswith("into English:\n\n\nこんにちは<end_of_turn>\n<start_of_turn>model\n"))
        self.assertEqual(gemma["options"]["stop"], ["<end_of_turn>"])
        self.assertEqual(gemma["options"]["num_ctx"], ts.N_CTX)  # always the same, so Ollama never reloads the model


if __name__ == "__main__":
    unittest.main()
