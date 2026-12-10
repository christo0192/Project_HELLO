"""Replay a capture folder through the real pipeline and write the flags as JSONL.

    python tools/replay.py --folder <capture folder> [--out flags.jsonl] [--fake-engines]
                           [--model-dir app/r1-watch/models] [--rules rules.json]

The folder holds ``messages.jsonl`` (Recall websocket messages, one per line) and optionally
``bind.json`` (the bind answer to use: bot id, bot participant id, rules). Without ``bind.json``
the bot id is taken from the first message and the section-7 default rules apply.

Each output line is one finished episode: ``{"rule_id", "participant_role", "started_ms",
"ended_ms", "measured", "stills"}``. With ``--fake-engines`` the fake decoder and analyser are used
(for fake-codec folders and tests); otherwise PyAV, MediaPipe and Silero must be installed and the
models present in ``--model-dir``. The identity engines run when their files are there:
AuraFace-v1 ``glintr100.onnx`` and the exported speaker model named by ``--voice-engine``
(``ecapa`` or ``redimnet2``), so the same folder can be replayed once per voice engine.

The wall clock is the media clock during a replay, so the stale rule never fires on old captures.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Iterable, Mapping, Sequence
from pathlib import Path
from typing import Any, TextIO

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from r1_watch.contracts import BindInfo, effective_rules, parse_bind  # noqa: E402
from r1_watch.engines import AnalysisPool  # noqa: E402
from r1_watch.pipeline import CallPipeline, FlagOut, PipelineDeps, StillOut  # noqa: E402


def _bind_for(folder: Path, first: Mapping[str, Any] | None) -> BindInfo:
    bind_path = folder / "bind.json"
    if bind_path.is_file():
        body = json.loads(bind_path.read_text(encoding="utf-8"))
        return parse_bind(body, body["booking_id"])
    bot_id = ""
    if first is not None:
        bot_id = str(((first.get("data") or {}).get("bot") or {}).get("id") or "")
    return BindInfo(
        booking_id="00000000-0000-4000-8000-000000000000",
        epoch=1,
        recall_bot_id=bot_id.lower(),
        bot_participant_id=None,
        session_id=None,
        round_id=None,
        mode="observe",
        video=True,
        capture=False,
        postcall=False,
        ruleset_version="r1-integrity-v1",
        rules=effective_rules({}),
        candidate_map=(),
    )


def make_deps(fake: bool, model_dir: str, voice_engine: str = "ecapa") -> PipelineDeps:
    if fake:
        from r1_watch.testing import (
            FakeCropper,
            FakeDecoder,
            FakeFaceAnalyser,
            FakeFaceEmbedder,
            FakeStillEncoder,
            FakeVoiceEmbedder,
            fake_vad,
        )

        return PipelineDeps(
            vad=fake_vad(),
            face_pool=AnalysisPool([FakeFaceAnalyser()]),
            decoder_factory=FakeDecoder,
            still_encoder=FakeStillEncoder(),
            analysis_timeout_s=5.0,
            voice_embedder=FakeVoiceEmbedder(),
            face_embedder=FakeFaceEmbedder(),
            face_cropper=FakeCropper(),
            voice_engine_word="fake",
        )
    from r1_watch.engines.face import MediaPipeFaceAnalyser
    from r1_watch.engines.face_id import AURAFACE_FILE, AlignedCropper, AuraFaceEmbedder
    from r1_watch.engines.voice import OnnxVoiceEmbedder, model_files
    from r1_watch.media import pyav_decoder_factory
    from r1_watch.stills import JpegStillEncoder
    from r1_watch.vad import SileroVad

    return PipelineDeps(
        vad=SileroVad(str(Path(model_dir) / "silero_vad.onnx")),
        face_pool=AnalysisPool([MediaPipeFaceAnalyser(model_dir)]),
        decoder_factory=pyav_decoder_factory,
        still_encoder=JpegStillEncoder(),
        analysis_timeout_s=30.0,
        # identity engines run when their model files are present (the evaluation compares engines)
        face_embedder=AuraFaceEmbedder(model_dir) if (Path(model_dir) / AURAFACE_FILE).is_file() else None,
        face_cropper=AlignedCropper(),
        voice_embedder=OnnxVoiceEmbedder(model_dir, voice_engine) if (Path(model_dir) / model_files(voice_engine)[0]).is_file() else None,
        voice_engine_word=voice_engine,
    )


def replay(messages: Iterable[Mapping[str, Any]], bind: BindInfo, deps: PipelineDeps) -> list[dict[str, Any]]:
    episodes: dict[str, dict[str, Any]] = {}
    order: list[str] = []

    def sink(out: Any) -> None:
        if isinstance(out, FlagOut):
            ep = out.episode
            row = episodes.get(ep.detection_id)
            if row is None:
                row = {
                    "rule_id": ep.rule_id,
                    "participant_role": ep.role,
                    "started_ms": ep.started_ms,
                    "ended_ms": None,
                    "measured": {},
                    "stills": 0,
                }
                episodes[ep.detection_id] = row
                order.append(ep.detection_id)
            row["ended_ms"] = ep.ended_ms
            row["measured"] = dict(ep.measured)
        elif isinstance(out, StillOut):
            row = episodes.get(out.detection_id)
            if row is not None:
                row["stills"] += 1

    pipeline = CallPipeline(bind, deps, sink)
    last_tick = None
    for msg in messages:
        t = _media_ms(msg)
        pipeline.handle(msg, t if t is not None else 0)
        if pipeline.media_now is not None and (last_tick is None or pipeline.media_now - last_tick >= 200):
            pipeline.tick(pipeline.media_now)
            last_tick = pipeline.media_now
    pipeline.finish()
    return [episodes[d] for d in order]


def _media_ms(msg: Mapping[str, Any]) -> int | None:
    from r1_watch.contracts import parse_iso_ms

    try:
        return parse_iso_ms(msg["data"]["data"]["timestamp"]["absolute"])
    except (KeyError, TypeError):
        return None


def write_jsonl(rows: Iterable[Mapping[str, Any]], out: TextIO) -> None:
    for row in rows:
        out.write(json.dumps(row, separators=(",", ":")) + "\n")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--folder", required=True)
    parser.add_argument("--out")
    parser.add_argument("--fake-engines", action="store_true")
    parser.add_argument("--model-dir", default=str(Path(__file__).resolve().parents[1] / "models"))
    parser.add_argument("--voice-engine", default="ecapa", choices=("ecapa", "redimnet2"))
    args = parser.parse_args(argv)
    folder = Path(args.folder)
    lines = [json.loads(line) for line in (folder / "messages.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    bind = _bind_for(folder, lines[0] if lines else None)
    deps = make_deps(args.fake_engines, args.model_dir, args.voice_engine)
    try:
        rows = replay(lines, bind, deps)
    finally:
        if deps.face_pool is not None:
            deps.face_pool.close()
    if args.out:
        with open(args.out, "w", encoding="utf-8", newline="\n") as fh:
            write_jsonl(rows, fh)
    else:
        write_jsonl(rows, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main())
