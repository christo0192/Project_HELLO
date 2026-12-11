"""The face engine's system libraries, and its CPU-only configuration.

On Linux MediaPipe loads ``libmediapipe.so`` with ctypes; that library links ``libGLESv2.so.2`` and
``libEGL.so.1`` even though the watcher runs both graphs on the CPU. When the image or the CI runner
lacks one (PR #547: PortAudio's removal took the GLES/EGL packages with it), every engine test
failed as a load error. The Linux test here runs ``ldd`` on every native library MediaPipe ships and
fails NAMING each library that does not resolve, so the cause is in the first line of the failure.

The other tests need no native code: the detector and the landmarker are created with the CPU
delegate, and an OSError while MediaPipe loads becomes the closed word
``face_system_library_missing`` (logged by the engine loader instead of a bare ``oserror``).
"""

from __future__ import annotations

import importlib.util
import os
import shutil
import subprocess
import sys
import types
from pathlib import Path
from typing import Any

import pytest

from r1_watch.app import KNOWN_LOAD_ERRORS
from r1_watch.engines import face as face_mod


def _mediapipe_root() -> Path | None:
    spec = importlib.util.find_spec("mediapipe")
    if spec is None or spec.origin is None:
        return None
    return Path(spec.origin).parent


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="ELF libraries and ldd: Linux only")
def test_every_shared_library_mediapipe_needs_resolves() -> None:
    root = _mediapipe_root()
    if root is None:
        if os.environ.get("R1_WATCH_REQUIRE_HEAVY") == "1":
            pytest.fail("mediapipe is not installed")
        pytest.skip("mediapipe is not installed")
    ldd = shutil.which("ldd")
    assert ldd, "ldd is missing (libc-bin)"
    natives = sorted(p for p in root.rglob("*.so*") if p.is_file())
    assert any(p.name == "libmediapipe.so" for p in natives), "libmediapipe.so not found in the wheel"
    missing: dict[str, set[str]] = {}
    for lib in natives:
        out = subprocess.run([ldd, str(lib)], capture_output=True, text=True, timeout=60).stdout
        for line in out.splitlines():
            if "not found" in line:
                missing.setdefault(line.split("=>")[0].strip(), set()).add(lib.name)
    assert not missing, (
        "system libraries MediaPipe needs are missing (add their apt packages to the Dockerfile runtime stage and the CI step): "
        + "; ".join(f"{name} (needed by {', '.join(sorted(users))})" for name, users in sorted(missing.items()))
    )


class _FakeBaseOptions:
    class Delegate:
        CPU = "cpu"
        GPU = "gpu"

    def __init__(self, model_asset_path: str | None = None, delegate: Any = None) -> None:
        self.model_asset_path = model_asset_path
        self.delegate = delegate


def _fake_vision(created: list[tuple[str, Any]]) -> Any:
    def options(**kwargs: Any) -> dict[str, Any]:
        return kwargs

    def factory(kind: str) -> Any:
        return types.SimpleNamespace(
            create_from_options=lambda opts: created.append((kind, opts)) or types.SimpleNamespace(close=lambda: None)
        )

    return types.SimpleNamespace(
        FaceDetector=factory("detector"),
        FaceLandmarker=factory("landmarker"),
        FaceDetectorOptions=options,
        FaceLandmarkerOptions=options,
        RunningMode=types.SimpleNamespace(IMAGE="image"),
    )


def test_both_graphs_are_created_with_the_cpu_delegate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("blaze_face_short_range.tflite", "face_landmarker.task"):
        (tmp_path / name).write_bytes(b"x")
    created: list[tuple[str, Any]] = []
    monkeypatch.setattr(face_mod, "load_mediapipe_tasks", lambda: (object(), _FakeBaseOptions, _fake_vision(created)))
    face_mod.MediaPipeFaceAnalyser(str(tmp_path))
    assert [kind for kind, _ in created] == ["detector", "landmarker"]
    for _kind, opts in created:
        assert opts["base_options"].delegate == _FakeBaseOptions.Delegate.CPU


def test_the_real_base_options_carry_the_cpu_delegate() -> None:
    if importlib.util.find_spec("mediapipe") is None:
        pytest.skip("mediapipe is not installed")
    face_mod.import_mediapipe()
    from mediapipe.tasks.python import BaseOptions

    opts = face_mod.cpu_base_options(BaseOptions, "model.task")
    assert opts.delegate == BaseOptions.Delegate.CPU
    assert int(BaseOptions.Delegate.CPU) == 0


def test_a_missing_system_library_is_a_closed_word(monkeypatch: pytest.MonkeyPatch) -> None:
    def boom() -> Any:
        raise OSError("libGLESv2.so.2: cannot open shared object file: No such file or directory")

    monkeypatch.setattr(face_mod, "import_mediapipe", boom)
    with pytest.raises(RuntimeError, match="^face_system_library_missing$"):
        face_mod.load_mediapipe_tasks()
    assert "face_system_library_missing" in KNOWN_LOAD_ERRORS
