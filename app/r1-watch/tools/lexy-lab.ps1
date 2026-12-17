# Lexy lab: local camera tests for the R1 watcher (Windows PowerShell 5.1).
#   .\lexy-lab.ps1 check
#   .\lexy-lab.ps1 face [--seconds 60] [--no-meet-like] ...
#   .\lexy-lab.ps1 --help
# Python: $env:LEXY_LAB_PYTHON, else C:\tmp\m044\wv\Scripts\python.exe.
# Models: $env:R1_WATCH_MODEL_DIR, else C:\tmp\m044\models.
# API keys are read by the Python side from the environment only; this script never touches them.

$python = $env:LEXY_LAB_PYTHON
if (-not $python) { $python = 'C:\tmp\m044\wv\Scripts\python.exe' }
if (-not (Test-Path $python)) {
    Write-Host "FAIL  Python not found at $python. Set `$env:LEXY_LAB_PYTHON to a Python 3.12 with mediapipe, opencv-python and av."
    exit 1
}

$watchRoot = Split-Path -Parent $PSScriptRoot
$oldPath = $env:PYTHONPATH
$oldModels = $env:R1_WATCH_MODEL_DIR
try {
    if (-not $env:R1_WATCH_MODEL_DIR) { $env:R1_WATCH_MODEL_DIR = 'C:\tmp\m044\models' }
    $env:PYTHONPATH = "$watchRoot;$PSScriptRoot"
    # Called from a PowerShell session, "--models deepseek,gemini" arrives as an array: join it back.
    $flat = @(foreach ($x in $args) { if ($x -is [array]) { $x -join ',' } else { $x } })
    & $python -m lexy_lab @flat
    $code = $LASTEXITCODE
}
finally {
    $env:PYTHONPATH = $oldPath
    $env:R1_WATCH_MODEL_DIR = $oldModels
}
exit $code
