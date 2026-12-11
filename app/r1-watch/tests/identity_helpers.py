"""Synthetic calls for the identity tests (fake codec, fake embedders; no person's data anywhere).

A "person" is a fake face identity (``who``) and a voice (a tone pitch, which the fake voice
embedder maps to a fixed speaker vector). ``segments`` say who sits in front of the camera and
speaks into the candidate's microphone at each moment.
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from typing import Any

from fake_recall import audio_message, participant_event, video_message

from r1_watch.engines import AnalysisPool
from r1_watch.pipeline import CallPipeline, FlagOut, MapOut, PipelineDeps
from r1_watch.testing import (
    FakeCropper,
    FakeDecoder,
    FakeFaceAnalyser,
    FakeFaceEmbedder,
    FakeStillEncoder,
    FakeVoiceEmbedder,
    default_bind,
    face_spec,
    fake_vad,
    fake_video_payload,
    silence_pcm,
    tone_pcm,
)

T0 = 1_765_000_000_000
BOT_PID = 900


@dataclass(frozen=True)
class Seg:
    start_s: float
    end_s: float
    who: int = 1
    freq: float = 220.0
    pid: int = 101
    yaw: float = 0.0


def speaking_at(sec: float) -> bool:
    """An answer rhythm: 14 s speaking, 4 s quiet."""
    return sec % 18 < 14


def identity_call(
    bot: str,
    segments: Sequence[Seg],
    *,
    seconds: float,
    bot_speaks: Sequence[tuple[float, float]] = (),
    bot_freq: float = 400.0,
    joins: Sequence[tuple[float, str, int]] = (),
    fps: int = 10,
    speak: Any = speaking_at,
) -> Iterator[dict[str, Any]]:
    """Messages of a call. ``joins``: (second, "join"|"leave", participant id)."""
    events = sorted(joins)
    step = 1000 // fps
    n = int(seconds * fps)
    ei = 0
    for i in range(n):
        sec = i / fps
        t = T0 + i * step
        while ei < len(events) and events[ei][0] <= sec:
            s, kind, pid = events[ei]
            yield participant_event(bot, kind, pid, T0 + int(s * 1000))
            ei += 1
        seg = next((g for g in segments if g.start_s <= sec < g.end_s), None)
        if seg is not None:
            talking = speak(sec)
            lips = 0.14 if talking and i % 2 else 0.02
            faces = [face_spec(who=seg.who, lip_open=lips, yaw=seg.yaw)]
            yield video_message(bot, seg.pid, t, fake_video_payload(faces=faces, key=(i % (fps * 2) == 0)))
            pcm = tone_pcm(step, freq=seg.freq) if talking else silence_pcm(step)
            yield audio_message(bot, seg.pid, t, pcm)
        if bot_speaks:
            on = any(a <= sec < b for a, b in bot_speaks)
            yield audio_message(bot, BOT_PID, t, tone_pcm(step, freq=bot_freq) if on else silence_pcm(step))


def build(bind: Any = None, *, video: bool = True, voice: bool = True, face: bool = True, capture: Any = None):  # type: ignore[no-untyped-def]
    bind = bind or default_bind(video=video)
    outs: list = []
    deps = PipelineDeps(
        vad=fake_vad(),
        face_pool=AnalysisPool([FakeFaceAnalyser()]),
        decoder_factory=FakeDecoder,
        still_encoder=FakeStillEncoder(),
        analysis_timeout_s=1.0,
        voice_embedder=FakeVoiceEmbedder() if voice else None,
        face_embedder=FakeFaceEmbedder() if face else None,
        face_cropper=FakeCropper() if face else None,
        voice_engine_word="ecapa",
        capture=capture,
    )
    return CallPipeline(bind, deps, outs.append), outs, bind


def drive(pipe: CallPipeline, msgs: Any, *, finish: bool = True) -> None:
    last = None
    for msg in msgs:
        pipe.handle(msg, (pipe.media_now or T0) + 300)
        now = pipe.media_now
        if now is not None and (last is None or now - last >= 200):
            pipe.tick(now + 300)
            last = now
    if finish:
        pipe.finish()


def flags(outs: list, rule: str | None = None) -> list[FlagOut]:
    return [o for o in outs if isinstance(o, FlagOut) and (rule is None or o.episode.rule_id == rule)]


def maps(outs: list) -> list[Any]:
    return [o.write for o in outs if isinstance(o, MapOut)]
