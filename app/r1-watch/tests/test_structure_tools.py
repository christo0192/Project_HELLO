"""Structure guarantees and the offline tools."""

from __future__ import annotations

import hashlib
import importlib
import importlib.util
import json
import os
import stat
import subprocess
import sys
import urllib.error
from pathlib import Path

import pytest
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
    "r1_watch.align",
    "r1_watch.transfer",
    "r1_watch.jobs",
    "r1_watch.mediafile",
    "r1_watch.postcall",
    "r1_watch.compose",
    "r1_watch.evalcap",
    "r1_watch.engines.vlm",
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


def _fetch_models_tool():  # type: ignore[no-untyped-def]
    spec = importlib.util.spec_from_file_location("r1_watch_fetch_models", ROOT / "tools" / "fetch_models.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _OneFileOpener:
    """Stands in for the https opener: serves ``body`` once, in two reads."""

    def __init__(self, body: bytes) -> None:
        self._body = body

    def open(self, url: str, timeout: float = 0) -> _OneFileOpener:  # noqa: ARG002
        self._left = [self._body[:3], self._body[3:], b""]
        return self

    def read(self, size: int) -> bytes:  # noqa: ARG002
        return self._left.pop(0)

    def __enter__(self) -> _OneFileOpener:
        return self

    def __exit__(self, *exc: object) -> None:
        return None


def test_fetched_model_files_are_readable_by_the_runtime_user(tmp_path: Path) -> None:
    # The image build fetches as root and the watcher runs as uid 1000. ``mkstemp`` creates the
    # download owner-only, and an owner-only model file is "permission denied" for every engine at
    # start (first deploy, 2026-12-13: /v1/ready never true). Fresh and cached files both end 0644.
    tool = _fetch_models_tool()
    body = b"model bytes for the mode test"
    entry = {"file": "m.onnx", "url": "https://example.invalid/m.onnx", "sha256": hashlib.sha256(body).hexdigest(), "bytes": len(body)}
    assert tool.fetch_entry(entry, tmp_path, opener=_OneFileOpener(body)) is True
    target = tmp_path / "m.onnx"
    assert target.read_bytes() == body
    assert [p.name for p in tmp_path.iterdir()] == ["m.onnx"]  # no partial file left behind
    if os.name == "posix":
        assert stat.S_IMODE(target.stat().st_mode) == 0o644
        os.chmod(target, 0o600)  # a file fetched by an older build, found in a cache
    assert tool.fetch_entry(entry, tmp_path, opener=_OneFileOpener(b"never read")) is True
    assert target.read_bytes() == body
    if os.name == "posix":
        assert stat.S_IMODE(target.stat().st_mode) == 0o644


class _FlakyOpener(_OneFileOpener):
    """Fails with each of ``faults`` in turn, then serves the file. A ``bytes`` fault is a cut-off body."""

    def __init__(self, body: bytes, *faults: Exception | bytes) -> None:
        super().__init__(body)
        self._faults = list(faults)
        self.calls = 0

    def open(self, url: str, timeout: float = 0) -> _OneFileOpener:
        self.calls += 1
        if not self._faults:
            return super().open(url, timeout)
        fault = self._faults.pop(0)
        if isinstance(fault, bytes):
            self._left = [fault, b""]
            return self
        raise fault


def _http_error(code: int) -> urllib.error.HTTPError:
    return urllib.error.HTTPError("https://example.invalid/m.onnx", code, "fault", None, None)  # type: ignore[arg-type]


def test_a_model_download_tries_again_only_when_that_can_help(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    tool = _fetch_models_tool()
    waits: list[float] = []
    monkeypatch.setattr(tool.time, "sleep", waits.append)
    body = b"model bytes for the retry test"
    entry = {"file": "m.onnx", "url": "https://example.invalid/m.onnx", "sha256": hashlib.sha256(body).hexdigest(), "bytes": len(body)}

    # A busy server, a broken line and a cut-off file, then the whole file.
    flaky = _FlakyOpener(body, _http_error(503), urllib.error.URLError("reset"), body[:5])
    assert tool.fetch_entry(entry, tmp_path, opener=flaky) is True
    assert (tmp_path / "m.onnx").read_bytes() == body
    assert (flaky.calls, waits) == (4, [5.0, 10.0, 20.0])
    (tmp_path / "m.onnx").unlink()

    # Still busy at the last try: the build fails. Gone, or a refused redirect: no second try.
    for faults, calls in (((503, 503, 503, 503, 503), 4), ((404,), 1), ((302,), 1)):
        failing = _FlakyOpener(body, *(_http_error(code) for code in faults))
        with pytest.raises(urllib.error.HTTPError):
            tool.fetch_entry(entry, tmp_path, opener=failing)
        assert failing.calls == calls

    # The right size with other content is never taken, and not asked for again.
    changed = _FlakyOpener(b"X" * len(body))
    assert tool.fetch_entry(entry, tmp_path, opener=changed) is False
    assert changed.calls == 1
    assert list(tmp_path.iterdir()) == []


def test_the_image_build_fails_when_the_runtime_user_cannot_read_a_model() -> None:
    docker = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    runtime_stage = docker.split("AS runtime", 1)[1]
    after_user = runtime_stage.split("USER 1000:1000", 1)[1]
    check = next(line for line in after_user.splitlines() if line.startswith("RUN python -c"))
    assert "/app/models" in check and "os.R_OK" in check and "sys.exit(" in check
    # After the last COPY into the image, so nothing copied later escapes the check.
    assert "COPY " not in after_user


REQUIREMENT_FILES = ("requirements.txt", "requirements-test.txt", "requirements-export.txt", "requirements-export-torch.txt")


def _requirements(name: str) -> list[str]:
    """Logical requirement lines (continuations joined), comments and ``-r`` includes left out."""
    out: list[str] = []
    joined = ""
    for raw in (ROOT / name).read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not joined and (not line or line.startswith("#") or line.startswith("-r ")):
            continue
        joined += " " + line.rstrip("\\").strip()
        if not line.endswith("\\"):
            out.append(joined.strip())
            joined = ""
    return out


def test_requirements_are_exactly_pinned() -> None:
    for name in REQUIREMENT_FILES:
        for req in _requirements(name):
            assert "==" in req.split()[0], f"{name}: {req} is not pinned"


def test_requirements_are_hash_pinned_and_installed_with_require_hashes() -> None:
    """Task B4 (LOW, supply chain): every requirement carries sha256 hashes, every install of them runs
    with --require-hashes, the PyTorch index is only ever an --index-url for the two torch builds, and
    every base image is pinned by digest."""
    import re

    for name in REQUIREMENT_FILES:
        reqs = _requirements(name)
        assert reqs, name
        for req in reqs:
            hashes = re.findall(r"--hash=sha256:([0-9a-f]+)", req)
            assert hashes and all(len(h) == 64 for h in hashes), f"{name}: {req.split()[0]} has no sha256 hash"
    torch = [r.split()[0] for r in _requirements("requirements-export-torch.txt")]
    assert sorted(t.split("==")[0] for t in torch) == ["torch", "torchaudio"]
    assert not any(r.split()[0].startswith(("torch==", "torchaudio==")) for r in _requirements("requirements-export.txt"))
    workflow = (ROOT.parent.parent / ".github" / "workflows" / "quality.yml").read_text(encoding="utf-8")
    watcher_job = workflow.split("\n  r1-watch:\n", 1)[1].split("\n  quality:\n", 1)[0]
    docker = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    for text in (docker, watcher_job):
        assert "--extra-index-url" not in text
        installs = [line for line in text.splitlines() if "pip install" in line and "-r " in line and not line.lstrip().startswith("#")]
        assert installs and all("--require-hashes" in line for line in installs), installs
        for line in installs:
            if "download.pytorch.org" in line:
                assert "--index-url https://download.pytorch.org/whl/cpu" in line and "--no-deps" in line
                assert line.rstrip(" \\").endswith("requirements-export-torch.txt")
    froms = [line for line in docker.splitlines() if line.startswith("FROM ")]
    assert len(froms) == 3 and all(re.match(r"FROM python:3\.12-slim-bookworm@sha256:[0-9a-f]{64} AS ", f) for f in froms), froms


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
    fa = out["rules"]["face_absent"]
    assert (fa["labels"], fa["hits"], fa["misses"], fa["false_flags"], fa["recall"], fa["delays_s"]) == (1, 1, 0, 1, 1.0, [2.0])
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
    assert "summary" in rows[-1] and rows[-1]["summary"]["vlm"] == "off"
    rows = rows[:-1]
    assert [r["rule_id"] for r in rows] == ["face_absent"] and rows[0]["stills"] == 3 and rows[0]["engine"] == "pb"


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


def test_replay_runs_an_evaluation_folder_with_a_vision_ai_configuration(tmp_path: Path) -> None:
    """The watcher's staff-trial capture folder replays through the pipeline; ``--config`` moves
    ``face_absent`` to the vision AI (fake client, no network) and the summary counts its calls."""
    import dataclasses

    from fake_recall import synthetic_call

    from r1_watch.engines import AnalysisPool
    from r1_watch.evalcap import EvalStore
    from r1_watch.pipeline import CallPipeline, PipelineDeps
    from r1_watch.testing import FakeDecoder, FakeFaceAnalyser, default_bind, fake_vad

    bind = dataclasses.replace(default_bind(), capture=True)
    store = EvalStore(str(tmp_path / "eval"), call_bytes=50 * 1024 * 1024, total_bytes=100 * 1024 * 1024, min_free_bytes=0)
    writer = store.open(bind)
    deps = PipelineDeps(
        vad=fake_vad(),
        face_pool=AnalysisPool([FakeFaceAnalyser()]),
        decoder_factory=FakeDecoder,
        analysis_timeout_s=5.0,
        eval_capture=writer,
    )
    pipe = CallPipeline(bind, deps, lambda o: None)
    for msg in synthetic_call(bind.recall_bot_id, 1_765_000_000_000, seconds=30, absent=(5, 20)):
        pipe.handle(msg, 0)
    pipe.finish()
    folder = Path(writer.path)
    assert writer.frames > 50 and (folder / "events.jsonl").is_file() and any((folder / "audio").iterdir())
    (tmp_path / "cfg.json").write_text(json.dumps({"rules": {"face_absent": {"engine": "vlm"}}}), encoding="utf-8")
    out = tmp_path / "flags.jsonl"
    subprocess.run(
        [
            sys.executable,
            str(ROOT / "tools" / "replay.py"),
            "--folder",
            str(folder),
            "--out",
            str(out),
            "--vlm",
            "fake",
            "--fake-engines",
            "--config",
            str(tmp_path / "cfg.json"),
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    rows = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()]
    summary = rows.pop()["summary"]
    # the saved frames are the fake codec's blank pictures: the fake vision AI sees no face at all
    assert summary["vlm_calls"] >= 10 and summary["vlm_parse_errors"] == 0
    assert [(r["rule_id"], r["engine"]) for r in rows] == [("face_absent", "vlm")]


def test_the_deploy_gate_asks_the_api_and_checks_ready_on_every_machine() -> None:
    """Task B4 (LOW): the "nothing running" gate asks the API's /live (the machine list is a
    check-then-act race), and after the deploy every machine must answer /v1/ready with this build."""
    wf = (ROOT.parent.parent / ".github" / "workflows" / "deploy-r1-watch.yml").read_text(encoding="utf-8")
    assert "/api/internal/r1/integrity/v1/live" in wf and 'select(.state == "started")' not in wf
    assert "/v1/ready" in wf and "fly-force-instance-id: $id" in wf and 'build="${GITHUB_SHA::12}"' in wf
    assert "R1_WATCH_BUILD=${GITHUB_SHA::12}" in wf
    for secret in ("FLY_API_TOKEN_R1_WATCH", "R1_INTEGRITY_SERVICE_SECRET", "R1_WATCH_INBOUND_SECRET"):
        assert f"secrets.{secret}" in wf
    assert 'echo "$SERVICE_SECRET' not in wf and 'echo "$INBOUND_SECRET' not in wf
