"""Replay recorded calls through the real analysis with any engine configuration; flags as JSONL.

Live-path replay (the same ``CallPipeline`` object a live socket runs):

    python tools/replay.py --folder <capture folder> [--out flags.jsonl] [--fake-engines]
        [--model-dir models] [--voice-engine ecapa|redimnet2] [--config engines.json]
        [--vlm off|fake|gemini] [--speed 0|1|<factor>]

A capture folder is either
- ``messages.jsonl`` (Recall websocket messages as received: H.264, per-participant audio, events)
  plus optional ``bind.json``, or
- an evaluation folder written by the watcher's ``capture`` mode (``frames/``, ``audio/``,
  ``events.jsonl``, ``bind.json``; ``r1_watch/evalcap.py``): the analysed frames go back through the
  pipeline as JPEG payloads.

Post-call replay (the stored file and the worker's OGG, through ``postcall.analyse``):

    python tools/replay.py --postcall --video call.mp4 --audio worker.ogg
        --recording-started-at 2026-12-14T09:30:00.000Z [--config engines.json] [--vlm ...]

``--config`` (JSON) changes the engine configuration without touching the data:
``{"rules": {"<rule_id>": {"engine": "pb|vlm|pb_vlm_confirm", "enabled": true, "thresholds": {...}}}}``
(any subset; the rest are the folder's bind rules or the section-7 defaults). Two runs with two
configurations over the same folder feed ``tools/score.py --compare``.

``--vlm``: ``off`` (default; a ``vlm`` rule then runs ``pb`` and the summary counts it), ``fake`` (a
deterministic stand-in, no network), or ``gemini`` (Google's OpenAI-compatible endpoint; the key is
read from the environment variable named by ``--vlm-key-env``, default ``R1_WATCH_GEMINI_API_KEY``;
use an evaluation key, never production's). ``vlm`` rules run on one frame every 2 s of the
candidate's camera; ``pb_vlm_confirm`` rules ask about each purpose-built episode's stills and carry
the answer in ``vlm_verdict``.

``--speed``: 0 = as fast as possible (default), 1 = real time, 2 = twice real time, ...

Output: one JSON line per finished episode ``{"rule_id", "engine", "origin", "participant_role",
"started_ms", "ended_ms", "measured", "stills", "vlm_verdict"}`` and, last, one ``{"summary": ...}``
line with the vision-AI counters and the run's settings (``score.py`` skips it).

The wall clock is the media clock during a replay, so the stale rule never fires on old captures.
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import os
import sys
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from pathlib import Path
from typing import Any, TextIO

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from r1_watch.contracts import BindInfo, effective_rules, parse_bind, parse_iso_ms  # noqa: E402
from r1_watch.engines import AnalysisPool  # noqa: E402
from r1_watch.pipeline import CallPipeline, FlagOut, PipelineDeps, StillOut  # noqa: E402


def rules_json(bind: BindInfo) -> dict[str, Any]:
    return {
        k: {"enabled": v.enabled, "engine": v.engine, "action": v.action, "thresholds": dict(v.thresholds)} for k, v in bind.rules.items()
    }


def apply_config(bind: BindInfo, config: Mapping[str, Any] | None) -> BindInfo:
    """The bind with rule settings overridden by ``--config`` (validated like bind values)."""
    if not config:
        return bind
    raw = rules_json(bind)
    for rule_id, over in (config.get("rules") or {}).items():
        if rule_id not in raw or not isinstance(over, Mapping):
            raise SystemExit(f"config: unknown rule {rule_id!r}")
        base = raw[rule_id]
        for key in ("enabled", "engine", "action"):
            if key in over:
                base[key] = over[key]
        if "thresholds" in over:
            base["thresholds"] = {**base["thresholds"], **dict(over["thresholds"])}
    return dataclasses.replace(bind, rules=effective_rules(raw))


#: a folder without ``bind.json`` does not say which participant is the bot; the live tracker
#: establishes nobody while the bot's id is unknown (review H2), so a replay states "none of these
#: participants is the bot" with an id no participant can have
NO_BOT_PARTICIPANT = -1


def default_bind(bot_id: str = "") -> BindInfo:
    return BindInfo(
        booking_id="00000000-0000-4000-8000-000000000000",
        epoch=1,
        recall_bot_id=bot_id.lower(),
        bot_participant_id=NO_BOT_PARTICIPANT,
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


def _bind_for(folder: Path, first: Mapping[str, Any] | None) -> BindInfo:
    bind_path = folder / "bind.json"
    if bind_path.is_file():
        body = json.loads(bind_path.read_text(encoding="utf-8"))
        return parse_bind(body, body["booking_id"])
    bot_id = ""
    if first is not None:
        bot_id = str(((first.get("data") or {}).get("bot") or {}).get("id") or "")
    return default_bind(bot_id)


def make_deps(fake: bool, model_dir: str, voice_engine: str = "ecapa", *, jpeg_frames: bool = False) -> PipelineDeps:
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
            decoder_factory=_jpeg_decoder() if jpeg_frames else FakeDecoder,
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
    from r1_watch.evalcap import JpegDecoder
    from r1_watch.media import pyav_decoder_factory
    from r1_watch.stills import JpegStillEncoder
    from r1_watch.vad import SileroVad

    return PipelineDeps(
        vad=SileroVad(str(Path(model_dir) / "silero_vad.onnx")),
        face_pool=AnalysisPool([MediaPipeFaceAnalyser(model_dir)]),
        decoder_factory=JpegDecoder if jpeg_frames else pyav_decoder_factory,
        still_encoder=JpegStillEncoder(),
        analysis_timeout_s=30.0,
        # identity engines run when their model files are present (the evaluation compares engines)
        face_embedder=AuraFaceEmbedder(model_dir) if (Path(model_dir) / AURAFACE_FILE).is_file() else None,
        face_cropper=AlignedCropper(),
        voice_embedder=OnnxVoiceEmbedder(model_dir, voice_engine) if (Path(model_dir) / model_files(voice_engine)[0]).is_file() else None,
        voice_engine_word=voice_engine,
    )


def _jpeg_decoder() -> Any:
    from r1_watch.evalcap import JpegDecoder

    return JpegDecoder


def fake_vlm_answer(jpeg: bytes) -> str:
    """A deterministic stand-in for dry runs: a face whenever the picture is not almost uniform."""
    import io

    import numpy as np
    from PIL import Image

    arr = np.asarray(Image.open(io.BytesIO(jpeg)).convert("L"), dtype=np.float32)
    seen = bool(arr.std() > 12.0)
    return json.dumps(
        {"faces_visible": int(seen), "candidate_face_visible": seen, "head": "camera", "eyes": "screen", "second_person": False}
    )


def make_vlm(kind: str, model: str, base_url: str, key_env: str) -> Any:
    from r1_watch.engines.vlm import FakeVisionClient, VlmEngine, build_engine

    if kind == "off":
        return VlmEngine(None)
    if kind == "fake":
        return VlmEngine(FakeVisionClient(fake_vlm_answer))
    key = os.environ.get(key_env, "")
    if not key:
        raise SystemExit(f"--vlm gemini needs the key in the environment variable {key_env}")
    return build_engine(key, model, base_url)


class _Rows:
    def __init__(self) -> None:
        self.rows: dict[str, dict[str, Any]] = {}
        self.order: list[str] = []
        self.stills: dict[str, list[bytes]] = {}

    def episode(self, ep: Any, engine: str, origin: str = "replay") -> dict[str, Any]:
        row = self.rows.get(ep.detection_id)
        if row is None:
            row = {
                "rule_id": ep.rule_id,
                "engine": engine,
                "origin": origin,
                "participant_role": ep.role,
                "started_ms": ep.started_ms,
                "ended_ms": None,
                "measured": {},
                "stills": 0,
                "vlm_verdict": None,
            }
            self.rows[ep.detection_id] = row
            self.order.append(ep.detection_id)
        row["ended_ms"] = ep.ended_ms
        row["measured"] = dict(ep.measured)
        return row

    def out(self) -> list[dict[str, Any]]:
        return [self.rows[d] for d in self.order]


def replay(
    messages: Iterable[Mapping[str, Any]],
    bind: BindInfo,
    deps: PipelineDeps,
    *,
    vlm: Any = None,
    speed: float = 0.0,
    sleep: Callable[[float], None] = time.sleep,
) -> list[dict[str, Any]]:
    from r1_watch.engines.vlm import VLM_RULES, VlmBudget, VlmTrack

    rows = _Rows()
    configured = vlm is not None and vlm.configured
    vlm_rules = {k: v for k, v in bind.rules.items() if v.enabled and v.engine == "vlm" and k in VLM_RULES} if configured else {}
    tracks: dict[int, VlmTrack] = {}
    budget = VlmBudget()

    def sink(out: Any) -> None:
        if isinstance(out, FlagOut):
            if out.episode.rule_id in vlm_rules:
                return  # the vision AI runs this rule in this configuration
            rows.episode(out.episode, "events" if out.settings.engine == "events" else "pb")
        elif isinstance(out, StillOut):
            row = rows.rows.get(out.detection_id)
            if row is not None:
                row["stills"] += 1
                rows.stills.setdefault(out.detection_id, []).append(out.jpeg)

    def tap(pid: int, frame: Any, excluded: str | None) -> None:
        if pipeline.tracker.role_of(pid) not in ("candidate", "provisional"):
            return
        track = tracks.get(pid)
        if track is None:
            track = tracks[pid] = VlmTrack(vlm, vlm_rules, pid, deps.ids, budget=budget)
        for ev in track.on_frame(frame, excluded):
            rows.episode(ev.episode, "vlm")

    deps.frame_tap = tap if vlm_rules else None
    pipeline = CallPipeline(bind, deps, sink)
    last_tick = None
    first_media: int | None = None
    started = time.monotonic()
    for msg in messages:
        t = _media_ms(msg)
        if speed > 0 and t is not None:
            first_media = t if first_media is None else first_media
            due = (t - first_media) / 1000 / speed - (time.monotonic() - started)
            if due > 0:
                sleep(due)
        pipeline.handle(msg, t if t is not None else 0)
        if pipeline.media_now is not None and (last_tick is None or pipeline.media_now - last_tick >= 200):
            pipeline.tick(pipeline.media_now)
            last_tick = pipeline.media_now
            for track in tracks.values():
                for ev in track.tick(pipeline.media_now):
                    rows.episode(ev.episode, "vlm")
    pipeline.finish()
    now = pipeline.media_now or 0
    for pid, track in tracks.items():
        person = pipeline._people.get(pid)
        for answer in list(person.answers) if person is not None else []:
            for ev in track.on_answer(answer):
                rows.episode(ev.episode, "vlm")
        for ev in track.close(now):
            rows.episode(ev.episode, "vlm")
    if configured:
        for det, row in rows.rows.items():
            settings = bind.rules.get(row["rule_id"])
            if settings is not None and settings.engine == "pb_vlm_confirm" and row["engine"] == "pb":
                jpegs = rows.stills.get(det, [])
                row["vlm_verdict"] = vlm.confirm(row["rule_id"], jpegs, budget) if jpegs else {"status": "no_stills"}
                row["engine"] = "pb_vlm_confirm"
    return rows.out()


def replay_postcall(
    video: str | None, audio: str | None, started_iso: str, rules: Mapping[str, Any], deps: Any
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    from r1_watch.postcall import analyse, parse_postcall

    req = parse_postcall(
        {
            "job_id": "00000000-0000-4000-8000-000000000001",
            "booking_id": "00000000-0000-4000-8000-000000000000",
            "session_id": None,
            "round_id": None,
            "recording_started_at": started_iso,
            "video_url": "file" if video else None,
            "audio_url": "file" if audio else None,
            "rules": rules,
            "candidate_only_inputs": None,
        }
    )
    result = analyse(req, deps, video_path=video, audio_path=audio, part_paths={}, reader=None, cancel=None)
    rows = _Rows()
    for f in result.findings:
        row = rows.episode(f.episode, f.engine or f.settings.reported_engine, "post_call")
        row["vlm_verdict"] = f.vlm_verdict
    for det, _n, _jpeg in result.stills:
        if det in rows.rows:
            rows.rows[det]["stills"] += 1
    cov = result.coverage
    summary = {
        "video_s": cov.video_ms // 1000,
        "audio_s": cov.audio_ms // 1000,
        "eyes_small_frames": cov.eyes_small_frames,
        "offset_file_ms": result.offset_file.offset_ms,
        "offset_file_confidence": result.offset_file.confidence,
        "offset_audio_ms": result.offset_audio.offset_ms,
        "offset_audio_confidence": result.offset_audio.confidence,
        "source": result.source_word,
        "vlm_fallbacks": result.vlm_fallbacks,
    }
    return rows.out(), summary


def _media_ms(msg: Mapping[str, Any]) -> int | None:
    try:
        return parse_iso_ms(msg["data"]["data"]["timestamp"]["absolute"])
    except (KeyError, TypeError):
        return None


def write_jsonl(rows: Iterable[Mapping[str, Any]], out: TextIO) -> None:
    for row in rows:
        out.write(json.dumps(row, separators=(",", ":")) + "\n")


def load_messages(folder: Path) -> tuple[Iterable[dict[str, Any]], BindInfo, bool]:
    """(messages, bind, jpeg_frames) for a messages.jsonl folder or an evaluation folder."""
    from r1_watch.evalcap import is_tombstone

    if is_tombstone(str(folder)):
        raise SystemExit("this folder is an erased call's, being deleted: there is nothing to replay")
    msgs_path = folder / "messages.jsonl"
    if msgs_path.is_file():
        lines = [json.loads(line) for line in msgs_path.read_text(encoding="utf-8").splitlines() if line.strip()]
        return lines, _bind_for(folder, lines[0] if lines else None), False
    if (folder / "frames").is_dir() or (folder / "audio").is_dir():
        from r1_watch.evalcap import folder_messages

        bind = _bind_for(folder, None)
        return folder_messages(str(folder), bind.recall_bot_id), bind, True
    raise SystemExit("folder has neither messages.jsonl nor an evaluation capture")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--folder")
    parser.add_argument("--postcall", action="store_true")
    parser.add_argument("--video")
    parser.add_argument("--audio")
    parser.add_argument("--recording-started-at")
    parser.add_argument("--out")
    parser.add_argument("--fake-engines", action="store_true")
    parser.add_argument("--model-dir", default=str(Path(__file__).resolve().parents[1] / "models"))
    parser.add_argument("--voice-engine", default="ecapa", choices=("ecapa", "redimnet2"))
    parser.add_argument("--config", help="JSON file with rule engine / threshold overrides")
    parser.add_argument("--vlm", default="off", choices=("off", "fake", "gemini"))
    parser.add_argument("--vlm-model", default="gemini-3.1-flash-lite")
    parser.add_argument("--vlm-base-url", default="https://generativelanguage.googleapis.com/v1beta/openai/")
    parser.add_argument("--vlm-key-env", default="R1_WATCH_GEMINI_API_KEY")
    parser.add_argument("--speed", type=float, default=0.0)
    args = parser.parse_args(argv)
    config = json.loads(Path(args.config).read_text(encoding="utf-8")) if args.config else None
    vlm = make_vlm(args.vlm, args.vlm_model, args.vlm_base_url, args.vlm_key_env)
    summary: dict[str, Any] = {"vlm": args.vlm, "config": config or {}}
    if args.postcall:
        if not args.recording_started_at or not (args.video or args.audio):
            raise SystemExit("--postcall needs --recording-started-at and --video and/or --audio")
        from r1_watch.postcall import JobDeps

        rules = rules_json(apply_config(default_bind(), config))
        live = make_deps(args.fake_engines, args.model_dir, args.voice_engine)
        face_factory: Any
        if args.fake_engines:
            from r1_watch.testing import FakeFaceAnalyser

            face_factory = FakeFaceAnalyser
        else:
            from r1_watch.engines.face import MediaPipeFaceAnalyser

            face_factory = lambda: MediaPipeFaceAnalyser(args.model_dir)  # noqa: E731
        deps = JobDeps(
            vad=live.vad,
            make_face_analyser=face_factory,
            still_encoder=live.still_encoder,
            voice_embedder=live.voice_embedder,
            face_embedder=live.face_embedder,
            face_cropper=live.face_cropper,
            voice_engine_word=live.voice_engine_word,
            vlm=vlm,
        )
        try:
            rows, extra = replay_postcall(args.video, args.audio, args.recording_started_at, rules, deps)
        finally:
            if live.face_pool is not None:
                live.face_pool.close()
        summary.update(extra)
    else:
        if not args.folder:
            raise SystemExit("--folder is required (or --postcall)")
        messages, bind, jpeg = load_messages(Path(args.folder))
        bind = apply_config(bind, config)
        deps = make_deps(args.fake_engines, args.model_dir, args.voice_engine, jpeg_frames=jpeg)
        try:
            rows = replay(messages, bind, deps, vlm=vlm, speed=args.speed)
        finally:
            if deps.face_pool is not None:
                deps.face_pool.close()
        summary["vlm_live_rules_as_pb"] = (
            sum(1 for v in bind.rules.values() if v.enabled and v.engine == "vlm") if not vlm.configured else 0
        )
    summary.update(vlm.counters.as_dict())
    lines = [*rows, {"summary": summary}]
    if args.out:
        with open(args.out, "w", encoding="utf-8", newline="\n") as fh:
            write_jsonl(lines, fh)
    else:
        write_jsonl(lines, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main())
