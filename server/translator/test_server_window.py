"""Tests for the server window's start/stop logic (no window is opened). Run: python -m unittest test_server_window"""
import socket
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path

import server_window as sw

FAKE_SERVER = textwrap.dedent("""
    import json, sys
    from http.server import BaseHTTPRequestHandler, HTTPServer
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            body = json.dumps({"name": "mtp-translator", "ready": True, "model": "fake", "backend": "test"}).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(body)
        def log_message(self, *args): pass
    server = HTTPServer(("127.0.0.1", int(sys.argv[1])), Handler)
    print("Downloading fake (1 MB) …"); print("\\r  50%", end=""); print("\\r 100%", end=""); print()
    print("fake ready", flush=True)
    server.serve_forever()
""")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for(condition, seconds=15):
    deadline = time.time() + seconds
    while time.time() < deadline:
        if condition():
            return True
        time.sleep(0.1)
    return False


class ServerWindowTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.script = Path(self.dir.name, "fake_server.py")
        self.script.write_text(FAKE_SERVER, encoding="utf-8")
        self.port = free_port()
        self.lines = []
        self.ollama, sw.OLLAMA = sw.OLLAMA, "http://127.0.0.1:9"  # never touch a real Ollama from a test

    def tearDown(self):
        sw.OLLAMA = self.ollama
        self.dir.cleanup()

    def control(self):
        return sw.ServerControl(lambda text, overwritten: self.lines.append((text, overwritten)), port=self.port,
                                command=[sys.executable, "-u", str(self.script), str(self.port)])

    def test_progress_lines_are_written_over(self):
        lines, rest = sw.split_output("Downloading …\r\n\r  10%\r  20%\nReady\r\npart\r")
        self.assertEqual(lines, [("Downloading …", False), ("", True), ("  10%", True), ("  20%", False), ("Ready", False)])
        self.assertEqual(rest, "part\r")

    def test_nothing_on_the_port_is_not_the_server(self):
        self.assertIsNone(sw.health(self.port, timeout=0.5))
        self.assertEqual(self.control().stop(), "")

    def test_start_shows_the_output_and_stop_ends_it(self):
        control = self.control()
        self.assertTrue(control.start())
        self.assertTrue(wait_for(lambda: (sw.health(self.port) or {}).get("ready")))
        self.assertTrue(control.running_here())
        self.assertIn(("fake ready", False), self.lines)
        self.assertIn((" 100%", False), self.lines)
        self.assertFalse(control.start(), "a second start while running")
        self.assertEqual(control.stop(), "here")
        self.assertTrue(wait_for(lambda: sw.health(self.port, timeout=0.5) is None))
        self.assertTrue(wait_for(lambda: ("Server stopped.", False) in self.lines))
        self.assertFalse(control.running_here())

    def test_a_server_started_elsewhere_is_found_and_stopped(self):
        proc = subprocess.Popen([sys.executable, "-u", str(self.script), str(self.port)], stdout=subprocess.DEVNULL)
        try:
            self.assertTrue(wait_for(lambda: sw.health(self.port) is not None))
            if sw.pid_on_port(self.port) is None:
                self.skipTest("no netstat or lsof here to find the process on the port")
            control = self.control()
            self.assertFalse(control.start())
            self.assertIn("already running", self.lines[-1][0])
            self.assertEqual(control.stop(), "elsewhere")
            self.assertTrue(wait_for(lambda: proc.poll() is not None))
        finally:
            if proc.poll() is None:
                proc.kill()


if __name__ == "__main__":
    unittest.main()
