"""Shared test setup.

Tests that need the native engines carry ``@pytest.mark.heavy``. They are skipped when MediaPipe,
ONNX Runtime, PyAV or the model files are missing, UNLESS ``R1_WATCH_REQUIRE_HEAVY=1`` is set (CI
sets it): then a missing package or model fails the run instead of skipping, so CI can never pass
by quietly skipping the engine tests.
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

HEAVY_PACKAGES = ("mediapipe", "onnxruntime", "av", "cv2")
MODEL_FILES = ("face_landmarker.task", "blaze_face_short_range.tflite", "silero_vad.onnx")


def model_dir() -> Path:
    return Path(os.environ.get("R1_WATCH_TEST_MODEL_DIR", str(ROOT / "models")))


def heavy_missing() -> list[str]:
    missing = [name for name in HEAVY_PACKAGES if importlib.util.find_spec(name) is None]
    missing += [f for f in MODEL_FILES if not (model_dir() / f).is_file()]
    return missing


def pytest_configure(config: pytest.Config) -> None:
    config.addinivalue_line("markers", "heavy: needs MediaPipe, ONNX Runtime, PyAV and the model files")


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    missing = heavy_missing()
    if not missing:
        return
    if os.environ.get("R1_WATCH_REQUIRE_HEAVY") == "1" and any("heavy" in item.keywords for item in items):
        raise pytest.UsageError("R1_WATCH_REQUIRE_HEAVY=1 but missing: " + ", ".join(missing))
    skip = pytest.mark.skip(reason="native engine or model missing: " + ", ".join(missing))
    for item in items:
        if "heavy" in item.keywords:
            item.add_marker(skip)


TEST_SECRET_KEY = bytes(range(32))
TEST_SECRET = "whsec_" + __import__("base64").b64encode(TEST_SECRET_KEY).decode()
SERVICE_SECRET = "s" * 40
INBOUND_SECRET = "i" * 40
