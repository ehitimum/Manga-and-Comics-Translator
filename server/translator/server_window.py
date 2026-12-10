"""A small window that starts and stops the translation server.

Open it by double-clicking "Translation Server.pyw" (or the desktop shortcut the window can make). The first start
sets up the Python environment, as start.ps1 does. Closing the window stops the server it started.
"""
from __future__ import annotations

import codecs
import json
import os
import queue
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
PORT = int(os.environ.get("MTP_TRANSLATOR_PORT", 8687))
OLLAMA = os.environ.get("OLLAMA_HOST_URL", "http://127.0.0.1:11434").rstrip("/")
SETTINGS = HERE / "window.json"
WINDOWS = os.name == "nt"
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
VENV_PYTHON = HERE / ".venv" / ("Scripts/python.exe" if WINDOWS else "bin/python")
LLAMA_WHEELS = "https://abetlen.github.io/llama-cpp-python/whl/cpu"

try:  # the model list lives in the server; importing it starts nothing
    sys.path.insert(0, str(HERE))
    from translator_server import DEFAULT_MODEL, MODELS
except Exception:  # pragma: no cover - a broken server file still lets the window open and show the error
    MODELS, DEFAULT_MODEL = {}, "translategemma"


def health(port: int = PORT, timeout: float = 1.5):
    """The server's /health answer, or None if nothing (or something else) answers on the port."""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=timeout) as response:
            body = json.load(response)
    except Exception:
        return None
    return body if isinstance(body, dict) and body.get("name") == "mtp-translator" else None


def split_output(buffer: str):
    """Splits server output into finished lines. A line ended by a lone carriage return (a download's percentage)
    will be written over by the next one. Returns ([(line, overwritten)], rest)."""
    lines = []
    while (match := re.search(r"\r\n|\r|\n", buffer)):
        if match.group() == "\r" and match.end() == len(buffer):
            break  # a \n may follow in the next chunk
        lines.append((buffer[:match.start()], match.group() == "\r"))
        buffer = buffer[match.end():]
    return lines, buffer


def pid_on_port(port: int = PORT):
    """The process listening on the port, found with netstat (Windows) or lsof; None if none or unknown."""
    try:
        if WINDOWS:
            out = subprocess.run(["netstat", "-ano", "-p", "TCP"], capture_output=True, text=True, creationflags=NO_WINDOW).stdout
            for line in out.splitlines():
                m = re.match(r"\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)", line)
                if m and int(m.group(1)) == port:
                    return int(m.group(2))
        else:
            out = subprocess.run(["lsof", "-ti", f"tcp:{port}", "-sTCP:LISTEN"], capture_output=True, text=True).stdout
            return int(out.split()[0]) if out.split() else None
    except (OSError, ValueError):
        return None
    return None


def kill_tree(pid: int):
    """Stops a process and what it started (an Ollama the server launched itself, for one)."""
    if WINDOWS:
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, creationflags=NO_WINDOW)
    else:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass


def unload_ollama_models():
    """Asks Ollama to drop the translation models from memory now, instead of after its usual 5 idle minutes."""
    tags = {m.get("ollama") for m in MODELS.values()} - {None}
    try:
        with urllib.request.urlopen(f"{OLLAMA}/api/ps", timeout=2) as response:
            loaded = json.load(response).get("models", [])
    except Exception:
        return []
    dropped = []
    for model in loaded:
        name = model.get("name") or model.get("model")
        if name in tags:
            request = urllib.request.Request(f"{OLLAMA}/api/generate", data=json.dumps({"model": name, "keep_alive": 0}).encode(),
                                             headers={"Content-Type": "application/json"})
            try:
                urllib.request.urlopen(request, timeout=10).read()
                dropped.append(name)
            except Exception:
                pass
    return dropped


class ServerControl:
    """Starts, watches and stops the server. log(text, overwrite) is called from a background thread."""

    def __init__(self, log, port: int = PORT, command=None):
        self.log, self.port, self.command = log, port, command
        self.proc: subprocess.Popen | None = None
        self.lock = threading.Lock()
        self.starting = False  # setting up or launching, before the process exists
        self.stopping = False  # Stop was pressed: the process's end is expected, and a pending start is called off

    def running_here(self) -> bool:
        return self.starting or (self.proc is not None and self.proc.poll() is None)

    def start(self, model: str = DEFAULT_MODEL) -> bool:
        """Starts the server in the background. False if it is already running, here or elsewhere."""
        with self.lock:
            if self.running_here():
                return False
            if health(self.port):
                self.log(f"The server is already running on http://127.0.0.1:{self.port}.", False)
                return False
            self.proc, self.starting, self.stopping = None, True, False
            threading.Thread(target=self._run, args=(model,), daemon=True).start()
            return True

    def _run(self, model: str):
        try:
            command = self.command
            if command is None:
                if not VENV_PYTHON.exists() and not self._set_up():
                    return
                command = [str(VENV_PYTHON), "-u", str(HERE / "translator_server.py"), "--model", model]
            env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1", "MTP_TRANSLATOR_PORT": str(self.port)}
            with self.lock:
                if self.stopping:
                    self.log("Start called off.", False)
                    return
                try:
                    proc = subprocess.Popen(command, cwd=HERE, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                            stderr=subprocess.STDOUT, creationflags=NO_WINDOW)
                except OSError as error:
                    self.log(f"Could not start the server: {error}", False)
                    return
                self.proc = proc
        finally:
            self.starting = False
        buffer, decoder = "", codecs.getincrementaldecoder("utf-8")("replace")  # a character may span two reads
        for chunk in iter(lambda: proc.stdout.read1(4096), b""):
            lines, buffer = split_output(buffer + decoder.decode(chunk))
            for line, overwritten in lines:
                self.log(line, overwritten)
        if buffer:
            self.log(buffer, False)
        proc.stdout.close()
        code = proc.wait()
        self.log("Server stopped." if self.stopping or code == 0 else f"The server stopped by itself (exit code {code}): see the lines above.", False)

    def _set_up(self) -> bool:
        """First start: a Python environment next to the server, and llama.cpp if a prebuilt package fits."""
        base = Path(sys.executable)
        if base.name.lower() == "pythonw.exe" and base.with_name("python.exe").exists():
            base = base.with_name("python.exe")
        steps = [
            ("Creating a Python environment (first start only) …", [str(base), "-m", "venv", str(HERE / ".venv")], True),
            ("Updating pip …", [str(VENV_PYTHON), "-m", "pip", "install", "--upgrade", "pip", "--quiet"], False),
            ("Installing llama.cpp if a prebuilt package fits this PC …",
             [str(VENV_PYTHON), "-m", "pip", "install", "llama-cpp-python", "--only-binary=:all:", "--extra-index-url", LLAMA_WHEELS, "--quiet"], False),
        ]
        for message, command, required in steps:
            self.log(message, False)
            result = subprocess.run(command, cwd=HERE, capture_output=True, text=True, errors="replace", creationflags=NO_WINDOW)
            if result.returncode != 0:
                if required:
                    self.log((result.stderr or result.stdout).strip() or "Setting up Python failed.", False)
                    return False
                if "llama" in message:
                    self.log("No prebuilt llama.cpp package for this Python: the server will use Ollama (https://ollama.com).", False)
        return True

    def stop(self) -> str:
        """Stops the server: the one this window started, else one running elsewhere on the port.
        Returns 'here', 'elsewhere' or '' (nothing was running)."""
        with self.lock:
            proc, self.stopping = self.proc, True
        if proc is not None and proc.poll() is None:
            kill_tree(proc.pid)
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
            stopped = "here"
        elif health(self.port) and (pid := pid_on_port(self.port)):
            kill_tree(pid)
            stopped = "elsewhere"
        elif self.starting:
            return "here"  # still setting up: it won't launch
        else:
            return ""
        dropped = unload_ollama_models()
        if dropped:
            self.log("Ollama let go of the model, so its memory is free again.", False)
        return stopped


def load_settings() -> dict:
    try:
        return json.loads(SETTINGS.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def save_settings(settings: dict):
    try:
        SETTINGS.write_text(json.dumps(settings, indent=2), encoding="utf-8")
    except OSError:
        pass


def make_desktop_shortcut() -> str:
    """A desktop shortcut that opens this window without a console. Returns its path (Windows only)."""
    pythonw = Path(sys.executable).with_name("pythonw.exe")
    target = pythonw if pythonw.exists() else Path(sys.executable)
    q = lambda value: str(value).replace("'", "''")  # a PowerShell single-quoted string
    script = (
        "$d=[Environment]::GetFolderPath('Desktop');"
        "$s=(New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $d 'Manga Translator server.lnk'));"
        f"$s.TargetPath='{q(target)}';$s.Arguments='\"{q(HERE / 'Translation Server.pyw')}\"';"
        f"$s.WorkingDirectory='{q(HERE)}';$s.Description='Start and stop the Manga Translator Pro translation server';"
        "$s.Save();$s.FullName"
    )
    result = subprocess.run(["powershell", "-NoProfile", "-Command", script], capture_output=True, text=True, creationflags=NO_WINDOW)
    if result.returncode != 0:
        raise OSError(result.stderr.strip() or "PowerShell could not make the shortcut.")
    return result.stdout.strip()


def main():
    import tkinter as tk
    from tkinter import messagebox, scrolledtext, ttk

    settings = load_settings()
    events: queue.Queue = queue.Queue()
    control = ServerControl(lambda text, overwritten: events.put(("log", text, overwritten)))

    root = tk.Tk()
    root.title("Manga Translator Pro · translation server")
    root.minsize(560, 380)
    frame = ttk.Frame(root, padding=12)
    frame.pack(fill="both", expand=True)

    status_row = ttk.Frame(frame)
    status_row.pack(fill="x")
    light = tk.Canvas(status_row, width=14, height=14, highlightthickness=0)
    dot = light.create_oval(2, 2, 12, 12, fill="#9e9e9e", outline="")
    light.pack(side="left")
    status = ttk.Label(status_row, text="Checking …", font=("Segoe UI", 11, "bold"))
    status.pack(side="left", padx=(8, 0))

    options = ttk.Frame(frame)
    options.pack(fill="x", pady=(12, 0))
    ttk.Label(options, text="Model").pack(side="left")
    names = {key: f"{model['name']} · {model['bytes'] // 1_000_000} MB" for key, model in MODELS.items()} or {DEFAULT_MODEL: DEFAULT_MODEL}
    keys = list(names)
    model_choice = ttk.Combobox(options, state="readonly", width=40, values=[names[k] for k in keys])
    chosen = settings.get("model") if settings.get("model") in names else DEFAULT_MODEL
    model_choice.current(keys.index(chosen) if chosen in keys else 0)
    model_choice.pack(side="left", padx=(8, 0))
    autostart = tk.BooleanVar(value=bool(settings.get("autostart")))

    def remember(*_):
        save_settings({"model": keys[model_choice.current()], "autostart": autostart.get()})
    model_choice.bind("<<ComboboxSelected>>", remember)
    ttk.Checkbutton(frame, text="Start the server when this window opens", variable=autostart, command=remember).pack(anchor="w", pady=(8, 0))

    buttons = ttk.Frame(frame)
    buttons.pack(fill="x", pady=(12, 0))
    start_button = ttk.Button(buttons, text="Start", command=lambda: begin())
    start_button.pack(side="left")
    stop_button = ttk.Button(buttons, text="Stop", command=lambda: end())
    stop_button.pack(side="left", padx=(8, 0))
    if WINDOWS:
        ttk.Button(buttons, text="Add desktop shortcut", command=lambda: shortcut()).pack(side="right")

    log = scrolledtext.ScrolledText(frame, height=14, wrap="word", state="disabled", font=("Consolas", 9))
    log.pack(fill="both", expand=True, pady=(12, 0))
    ttk.Label(frame, text="Closing this window stops the server it started. The extension falls back to Chrome's translator while the server is off.",
              wraplength=520, foreground="#616161").pack(anchor="w", pady=(8, 0))

    overwrite_last = False

    def write(text: str, overwritten: bool):
        nonlocal overwrite_last
        log.configure(state="normal")
        if overwrite_last:
            log.delete("end-2l linestart", "end-1c")
        log.insert("end", text + "\n")
        log.configure(state="disabled")
        log.see("end")
        overwrite_last = overwritten

    def begin():
        remember()
        if control.start(keys[model_choice.current()]):
            write(f"Starting {names[keys[model_choice.current()]]} …", False)

    def end():
        stop_button.state(["disabled"])

        def work():
            events.put(("stopped", control.stop()))
        threading.Thread(target=work, daemon=True).start()

    def shortcut():
        try:
            messagebox.showinfo("Desktop shortcut", f"Made {make_desktop_shortcut()}")
        except OSError as error:
            messagebox.showerror("Desktop shortcut", str(error))

    def show(state: dict | None):
        here = control.running_here()
        if state and state.get("ready"):
            colour, text = "#2e7d32", f"Running · {state.get('model', '')} ({state.get('backend', '')})"
            if not here:
                text += " · started outside this window"
        elif state and state.get("error"):
            colour, text = "#c62828", "The model could not start: see below"
        elif state or here:
            colour, text = "#f9a825", "Starting … (the first start downloads the model)"
        else:
            colour, text = "#9e9e9e", "Stopped"
        light.itemconfigure(dot, fill=colour)
        status.configure(text=text)
        start_button.state(["disabled"] if state or here else ["!disabled"])
        stop_button.state(["!disabled"] if state or here else ["disabled"])

    def watch():
        while True:
            events.put(("health", health()))
            time.sleep(2)

    def pump():
        try:
            while True:
                event = events.get_nowait()
                if event[0] == "log":
                    write(event[1], event[2])
                elif event[0] == "health":
                    show(event[1])
                elif event[0] == "stopped" and event[1] != "here":  # the server's own thread reports a stop here
                    write("Stopped the server that was running outside this window." if event[1] else "Nothing was running.", False)
        except queue.Empty:
            pass
        root.after(150, pump)

    def close():
        if control.running_here():
            control.stop()
        root.destroy()

    root.protocol("WM_DELETE_WINDOW", close)
    threading.Thread(target=watch, daemon=True).start()
    pump()
    if autostart.get():
        root.after(300, lambda: None if health() else begin())
    root.mainloop()


if __name__ == "__main__":
    main()
