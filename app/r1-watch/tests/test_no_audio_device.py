"""The face engine must load on a headless machine: MediaPipe may never import an audio backend.

``import mediapipe`` pulls in its audio tasks, whose microphone helper imports ``sounddevice``,
which initialises PortAudio at import time and raises on a machine without an audio server (the
Fly container, the CI runner). ``import_mediapipe`` must prevent that import entirely. The test puts
a booby-trapped ``sounddevice`` first on the path of a fresh interpreter: any import of it raises.
A control run proves the trap fires for a plain ``import mediapipe``.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest
from conftest import ROOT, model_dir

pytestmark = pytest.mark.heavy

TRAP = "raise RuntimeError('audio_backend_touched')\n"


def _run(tmp_path: Path, body: str) -> subprocess.CompletedProcess[str]:
    trap = tmp_path / "trap"
    trap.mkdir(exist_ok=True)
    (trap / "sounddevice.py").write_text(TRAP, encoding="utf-8")
    code = f"import sys\nsys.path.insert(0, {str(trap)!r})\nsys.path.insert(1, {str(ROOT)!r})\n" + body
    return subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=300)


def test_the_trap_fires_for_a_plain_mediapipe_import(tmp_path: Path) -> None:
    proc = _run(tmp_path, "import mediapipe\n")
    assert proc.returncode != 0 and "audio_backend_touched" in proc.stderr


def test_the_face_engine_loads_without_importing_an_audio_backend(tmp_path: Path) -> None:
    body = (
        "from r1_watch.engines.face import MediaPipeFaceAnalyser, import_mediapipe\n"
        "import_mediapipe()\n"
        "from mediapipe.tasks.python import vision\n"
        "assert sys.modules['sounddevice'] is None\n"
        f"analyser = MediaPipeFaceAnalyser({str(model_dir())!r})\n"
        "analyser.warm_up()\n"
        "analyser.close()\n"
        "print('engine_ok')\n"
    )
    proc = _run(tmp_path, body)
    assert proc.returncode == 0, proc.stderr[-2000:]
    assert "engine_ok" in proc.stdout and "audio_backend_touched" not in proc.stderr
