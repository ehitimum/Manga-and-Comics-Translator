import json
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer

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
