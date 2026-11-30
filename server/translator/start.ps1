# Windows: start the local translation server. First run sets everything up.
#   Right-click > Run with PowerShell, or:  powershell -ExecutionPolicy Bypass -File start.ps1
# Needs Python 3.10+ (python.org). Uses llama.cpp if a prebuilt package exists for your Python and runs on
# your processor, otherwise Ollama (install from https://ollama.com) — nothing is compiled.
# Smaller, faster but weaker model: add --model cat to the command above.
Set-Location $PSScriptRoot
if (Get-Command py -ErrorAction SilentlyContinue) { $pyExe = 'py'; $pyArgs = @('-3') }
elseif (Get-Command python -ErrorAction SilentlyContinue) { $pyExe = 'python'; $pyArgs = @() }
else { $pyExe = $null }
if (-not $pyExe) { Write-Host 'Python is not installed. Get it from https://www.python.org/downloads/ (tick "Add python.exe to PATH").'; Read-Host 'Press Enter to close'; exit 1 }
if (-not (Test-Path '.venv')) {
  Write-Host 'Creating a Python environment (first run only)...'
  & $pyExe @pyArgs -m venv .venv
  & .\.venv\Scripts\python.exe -m pip install --upgrade pip --quiet
  & .\.venv\Scripts\python.exe -m pip install llama-cpp-python --only-binary=:all: --extra-index-url https://abetlen.github.io/llama-cpp-python/whl/cpu --quiet
  if ($LASTEXITCODE -ne 0) { Write-Host 'No prebuilt llama.cpp package for this Python. The server will use Ollama instead (https://ollama.com).' }
}
& .\.venv\Scripts\python.exe translator_server.py @args
if ($LASTEXITCODE -ne 0) { Read-Host 'Press Enter to close' }
