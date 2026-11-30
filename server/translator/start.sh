#!/usr/bin/env sh
# macOS / Linux: start the local translation server. First run sets everything up.
# Uses llama.cpp if a prebuilt package installs, otherwise Ollama (https://ollama.com) — nothing is compiled.
set -e
cd "$(dirname "$0")"
if [ ! -d .venv ]; then
  echo "Creating a Python environment (first run only)..."
  python3 -m venv .venv
  .venv/bin/python -m pip install --upgrade pip --quiet
  .venv/bin/python -m pip install llama-cpp-python --only-binary=:all: --extra-index-url https://abetlen.github.io/llama-cpp-python/whl/cpu --quiet \
    || echo "No prebuilt llama.cpp package for this Python. The server will use Ollama instead (https://ollama.com)."
fi
exec .venv/bin/python translator_server.py "$@"
