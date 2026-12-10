"""Shared test setup.

Tests that need native engines or real model files carry one of three markers:

- ``heavy``: MediaPipe, ONNX Runtime, PyAV and the B1 model files;
- ``identity_face``: ONNX Runtime and AuraFace-v1's ``glintr100.onnx``;
- ``media``: PyAV (B3: post-call and compose on synthetic media made in the tests);
- ``identity_voice``: ONNX Runtime and BOTH exported speaker models with their sidecars
  (``voice_ecapa.*``, ``voice_redimnet2.*``; made by ``tools/export_voice_models.py``, which needs
  PyTorch and therefore runs only in CI and in the image build).

A test is skipped when what its markers need is missing, UNLESS ``R1_WATCH_REQUIRE_HEAVY=1`` is set
(CI sets it): then a missing package or model fails the run instead of skipping, so CI can never
pass by quietly skipping the engine tests.
"""

from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tools"))

NEEDS: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "heavy": (("mediapipe", "onnxruntime", "av", "cv2"), ("face_landmarker.task", "blaze_face_short_range.tflite", "silero_vad.onnx")),
    "identity_face": (("onnxruntime",), ("glintr100.onnx",)),
    "identity_voice": (("onnxruntime",), ("voice_ecapa.onnx", "voice_ecapa.json", "voice_redimnet2.onnx", "voice_redimnet2.json")),
    # PyAV only (with its bundled libx264, Opus and AAC encoders): the post-call and compose tests
    # make their own small synthetic media
    "media": (("av",), ()),
}
# kept for older imports
HEAVY_PACKAGES = NEEDS["heavy"][0]
MODEL_FILES = NEEDS["heavy"][1]


def model_dir() -> Path:
    return Path(os.environ.get("R1_WATCH_TEST_MODEL_DIR", str(ROOT / "models")))


def missing_for(marker: str) -> list[str]:
    packages, files = NEEDS[marker]
    missing = [name for name in packages if importlib.util.find_spec(name) is None]
    missing += [f for f in files if not (model_dir() / f).is_file()]
    return missing


def heavy_missing() -> list[str]:
    return missing_for("heavy")


def pytest_configure(config: pytest.Config) -> None:
    for marker in NEEDS:
        config.addinivalue_line("markers", f"{marker}: needs native engines or model files (see conftest)")


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    require = os.environ.get("R1_WATCH_REQUIRE_HEAVY") == "1"
    for marker in NEEDS:
        used = [item for item in items if marker in item.keywords]
        if not used:
            continue
        missing = missing_for(marker)
        if not missing:
            continue
        if require:
            raise pytest.UsageError(f"R1_WATCH_REQUIRE_HEAVY=1 but missing for {marker}: " + ", ".join(missing))
        skip = pytest.mark.skip(reason=f"{marker}: native engine or model missing: " + ", ".join(missing))
        for item in used:
            item.add_marker(skip)


TEST_SECRET_KEY = bytes(range(32))
TEST_SECRET = "whsec_" + __import__("base64").b64encode(TEST_SECRET_KEY).decode()
SERVICE_SECRET = "s" * 40
INBOUND_SECRET = "i" * 40
