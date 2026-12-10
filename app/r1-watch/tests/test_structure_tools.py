"""Structure guarantees and the offline tools."""

from __future__ import annotations

import importlib
import json
import subprocess
import sys
from pathlib import Path

from conftest import ROOT

NATIVE = ("mediapipe", "onnxruntime", "av", "cv2")
CORE_MODULES = (
    "r1_watch.contracts",
    "r1_watch.config",
    "r1_watch.log",
    "r1_watch.signature",
    "r1_watch.security",
    "r1_watch.identity",
    "r1_watch.vad",
    "r1_watch.rules",
    "r1_watch.media",
    "r1_watch.observations",
    "r1_watch.engines",
    "r1_watch.engines.face",
    "r1_watch.stills",
    "r1_watch.pipeline",
    "r1_watch.api_client",
    "r1_watch.outbox",
    "r1_watch.session",
    "r1_watch.server",
    "r1_watch.app",
    "r1_watch.testing",
)


def test_core_modules_import_without_native_engines() -> None:
    code = (
        "import sys, importlib\n"
        f"for m in {CORE_MODULES!r}: importlib.import_module(m)\n"
        f"print([n for n in {NATIVE!r} if n in sys.modules])\n"
    )
    out = subprocess.run([sys.executable, "-c", code], cwd=ROOT, capture_output=True, text=True, check=True)
    assert out.stdout.strip() == "[]"


def test_nothing_reaches_into_other_apps() -> None:
    for path in (ROOT / "r1_watch").rglob("*.py"):
        text = path.read_text(encoding="utf-8")
        for forbidden in ("app/api", "app/web", "app/voice-livekit", "supabase", "verdict.ts", "scorer.ts", "r1-assessment"):
            assert forbidden not in text.replace("app/api/src/integrations/recall/webhook-verify.ts", "").replace(
                "app/api/src/lib/r1/meet/media.ts", ""
            ).replace("app/api/src/integrations/recall/settings.ts", ""), f"{path.name} mentions {forbidden}"


def test_no_print_or_raw_logging_in_the_service() -> None:
    for path in (ROOT / "r1_watch").rglob("*.py"):
        if path.name == "testing.py":
            continue
        text = path.read_text(encoding="utf-8")
        assert "print(" not in text, path.name
        assert "import logging" not in text, path.name


def test_models_lock_is_pinned_and_complete() -> None:
    lock = json.loads((ROOT / "models.json").read_text(encoding="utf-8"))
    names = {m["file"] for m in lock["models"]}
    assert names == {"face_landmarker.task", "blaze_face_short_range.tflite", "silero_vad.onnx", "glintr100.onnx"}
    for m in lock["models"]:
        assert m["url"].startswith("https://") and len(m["sha256"]) == 64 and m["bytes"] > 0 and m["licence"]
    # AuraFace: only the recognition file, pinned to a revision (never the repository's other packs)
    aura = next(m for m in lock["models"] if m["file"] == "glintr100.onnx")
    assert "/resolve/af6d057c9b0ec4071d4c49c80e3539258798b609/" in aura["url"]
    exports = {e["engine"]: e for e in lock["exports"]}
    assert set(exports) == {"ecapa", "redimnet2"}
    for e in exports.values():
        assert e["licence"] and e["model"] and e["outputs"] == [f"voice_{e['engine']}.onnx", f"voice_{e['engine']}.json"]
        for src in e["sources"]:
            assert src["url"].startswith("https://") and len(src["sha256"]) == 64 and src["bytes"] > 0
            assert ".." not in src["file"]
            # pinned: a revision hash or a release tag, never a moving branch
            assert "/main/" not in src["url"] and "/master/" not in src["url"]


def test_runtime_image_has_no_pytorch() -> None:
    runtime = (ROOT / "requirements.txt").read_text(encoding="utf-8")
    assert "torch" not in runtime and "speechbrain" not in runtime
    docker = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    runtime_stage = docker.split("AS runtime", 1)[1]
    assert "requirements-export" not in runtime_stage and "COPY --from=voice-export /opt/voice/ /app/models/" in runtime_stage


def test_requirements_are_exactly_pinned() -> None:
    for name in ("requirements.txt", "requirements-test.txt", "requirements-export.txt"):
        for line in (ROOT / name).read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or line.startswith("-r "):
                continue
            assert "==" in line, f"{name}: {line} is not pinned"


def test_score_tool() -> None:
    score = importlib.import_module("score")
    flags = [
        {"rule_id": "face_absent", "started_ms": 10_000, "ended_ms": 20_000},
        {"rule_id": "face_absent", "started_ms": 90_000, "ended_ms": 95_000},
    ]
    labels = [
        {"rule_id": "face_absent", "started_ms": 8_000, "ended_ms": 21_000},
        {"rule_id": "faces_multiple", "started_ms": 1, "ended_ms": 2},
    ]
    out = score.score(flags, labels, 5)
    assert out["rules"]["face_absent"] == {
        "labels": 1,
        "flags": 2,
        "hits": 1,
        "misses": 0,
        "false_flags": 1,
        "recall": 1.0,
        "precision": 0.5,
        "delays_s": [2.0],
    }
    assert out["rules"]["faces_multiple"]["recall"] == 0.0


def test_replay_tool_runs_a_capture_folder(tmp_path: Path) -> None:
    from fake_recall import synthetic_call

    from r1_watch.testing import default_bind

    bot = default_bind().recall_bot_id
    lines = [json.dumps(m) for m in synthetic_call(bot, 1_765_000_000_000, seconds=40, absent=(10, 25))]
    (tmp_path / "messages.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
    out = tmp_path / "flags.jsonl"
    proc = subprocess.run(
        [sys.executable, str(ROOT / "tools" / "replay.py"), "--folder", str(tmp_path), "--out", str(out), "--fake-engines"],
        capture_output=True,
        text=True,
        check=True,
    )
    assert proc.returncode == 0
    rows = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()]
    assert [r["rule_id"] for r in rows] == ["face_absent"] and rows[0]["stills"] == 3


def test_config_refusal_exits_with_a_closed_word() -> None:
    proc = subprocess.run(
        [sys.executable, "-m", "r1_watch"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        env={"PATH": "", "SYSTEMROOT": __import__("os").environ.get("SYSTEMROOT", "")},
    )
    assert proc.returncode == 78
    line = json.loads(proc.stdout.strip().splitlines()[-1])
    assert line["event"] == "r1_watch_config_invalid" and line["reason"] == "missing_recall_webhook_secret"
