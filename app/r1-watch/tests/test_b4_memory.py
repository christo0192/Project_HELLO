"""Task B4: memory and event-loop pressure (M4) and decoding only what is watched (M8)."""

from __future__ import annotations

import json
import time
from dataclasses import replace
from typing import Any

import numpy as np
import pytest
from fake_recall import audio_message, participant_event, video_message
from identity_helpers import T0, build

import r1_watch.session as session_mod
from r1_watch.identity import ESTABLISH_MS
from r1_watch.media import DecodedFrame
from r1_watch.session import QUEUE_HARD_BYTES, QUEUE_SOFT_BYTES, LiveSession, peek_event, peek_video_stream
from r1_watch.stills import RING_MAX_BYTES, JpegStillEncoder, StillRing
from r1_watch.testing import FakeDecoder, face_spec, fake_video_payload, silence_pcm

BOT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"


def text(msg: dict[str, Any]) -> str:
    return json.dumps(msg, separators=(",", ":"))


# ── M4: classify past the soft bound without parsing ─────────────────────────


def test_m4_peek_reads_event_participant_and_stream_without_parsing() -> None:
    video = text(video_message(BOT, 101, T0, b"\x00" * 3_000_000, kind="screenshare"))
    assert peek_event(video) == "video_separate_h264.data"
    assert peek_video_stream(video) == (101, "screenshare")
    assert peek_event(text(audio_message(BOT, 7, T0, silence_pcm(200)))) == "audio_separate_raw.data"
    assert peek_event(text(participant_event(BOT, "join", 7, T0))) == "participant_events.join"
    assert peek_event('{"data":{"pad":"' + "x" * 300 + '"},"event":"late"}') is None  # not first: the caller parses
    two = video.replace('"type":"screenshare"', '"type":"screenshare","x":{"type":"webcam"}')
    assert peek_video_stream(two) is None  # ambiguous: never guessed
    started = time.perf_counter()
    for _ in range(10):
        peek_event(video)
        peek_video_stream(video)
    assert (time.perf_counter() - started) / 10 < 0.05  # a 4 MB message: a scan, not a parse


class _FullInbound:
    def __init__(self, used: int) -> None:
        self.bytes = used
        self.items: list[tuple[str, Any]] = []

    def put(self, kind: str, item: Any, size: int) -> None:
        self.items.append((kind, item))
        self.bytes += size


class _Log:
    def warn(self, *_a: Any, **_k: Any) -> None:
        pass


def _bare_session(used: int) -> LiveSession:
    s = LiveSession.__new__(LiveSession)
    s.messages = 0
    s.backpressure_drops = 0
    s.slow_classify = 0
    s._inbound = _FullInbound(used)  # type: ignore[assignment]
    s._log = _Log()  # type: ignore[assignment]
    return s


def test_m4_offer_past_the_soft_bound_never_parses_on_the_event_loop(monkeypatch: pytest.MonkeyPatch) -> None:
    def no_parse(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("json.loads ran on the event loop")

    monkeypatch.setattr(session_mod.json, "loads", no_parse)
    s = _bare_session(QUEUE_SOFT_BYTES)
    s.offer(text(video_message(BOT, 101, T0, b"\x01" * 200_000)))
    s.offer(text(audio_message(BOT, 101, T0, silence_pcm(200))))
    assert s._inbound.items[0] == ("drop", (101, "webcam"))  # type: ignore[attr-defined]
    assert s._inbound.items[1][0] == "raw"  # type: ignore[attr-defined]
    assert s.backpressure_drops == 1 and s.slow_classify == 0
    full = _bare_session(QUEUE_HARD_BYTES)
    full.offer(text(audio_message(BOT, 101, T0, silence_pcm(200))))
    assert full._inbound.items == [] and full.backpressure_drops == 1  # type: ignore[attr-defined]


# ── M4: the still ring is bounded by bytes, recent seconds kept dense ────────


def test_m4_the_still_ring_is_bounded_by_bytes_and_keeps_the_last_minute_dense() -> None:
    ring = StillRing()
    for i in range(300):
        ring.add(T0 + i * 1000, b"j" * 100_000)
    assert ring.bytes <= RING_MAX_BYTES and sum(len(s.jpeg) for s in ring._ring) == ring.bytes
    newest = T0 + 299_000
    recent = [s.t_ms for s in ring._ring if newest - s.t_ms <= 60_000]
    assert recent == list(range(newest - 60_000, newest + 1, 1000))  # one a second
    assert ring._ring[0].t_ms < newest - 60_000  # older moments are still reachable, thinned
    assert ring.thinned > 0
    big = StillRing()
    for i in range(300):
        big.add(T0 + i * 1000, b"j" * 300 * 1024)  # every still at the 300 KB cap
    assert big.bytes <= RING_MAX_BYTES


class _Img:
    def to_rgb(self, max_side: int) -> tuple[Any, float]:
        return np.full((max_side * 9 // 16, max_side, 3), 128, dtype=np.uint8), 1.0


def test_m4_stills_are_encoded_without_the_extra_optimize_pass(monkeypatch: pytest.MonkeyPatch) -> None:
    from PIL import Image

    seen: list[dict[str, Any]] = []
    real = Image.Image.save

    def spy(self: Any, fp: Any, format: Any = None, **params: Any) -> Any:  # noqa: A002
        seen.append(params)
        return real(self, fp, format, **params)

    monkeypatch.setattr(Image.Image, "save", spy)
    data = JpegStillEncoder().encode(DecodedFrame(T0, 1280, 720, True, _Img()))  # type: ignore[arg-type]
    assert data is not None and data[:2] == b"\xff\xd8"
    assert seen and not any(p.get("optimize") for p in seen)


# ── M8: only analysis targets are decoded ─────────────────────────────────────


def test_m8_a_co_guest_camera_is_never_decoded() -> None:
    pipe, _outs, bind = build()
    decoders: list[Any] = []

    class Counting(FakeDecoder):
        def __init__(self) -> None:
            super().__init__()
            self.calls = 0
            decoders.append(self)

        def decode(self, data: bytes, t_ms: int) -> Any:
            self.calls += 1
            return super().decode(data, t_ms)

    pipe.deps = replace(pipe.deps, decoder_factory=Counting)
    bot = bind.recall_bot_id
    guest_msgs = 0
    pipe.handle(participant_event(bot, "join", 101, T0), T0)
    for i in range(400):  # 40 s at 10 fps
        t = T0 + i * 100
        if i == 200:
            pipe.handle(participant_event(bot, "join", 102, t), t + 300)
        pipe.handle(video_message(bot, 101, t, fake_video_payload(faces=[face_spec(who=1)], key=(i % 20 == 0))), t + 300)
        if i >= 200:
            pipe.handle(video_message(bot, 102, t, fake_video_payload(faces=[face_spec(who=2)], key=(i % 20 == 0))), t + 300)
            guest_msgs += 1
        if i % 2 == 0:
            pipe.tick(t + 300)
    assert T0 + ESTABLISH_MS < T0 + 20_000 and pipe.tracker.candidate_id == 101
    assert pipe.tracker.role_of(102) == "other"
    assert len(decoders) == 1 and decoders[0].calls == 400  # the candidate's camera only
    assert pipe.frames_not_watched == guest_msgs
    pipe.finish()


def test_m4_twelve_calls_fit_the_machine_by_the_readme_arithmetic() -> None:
    from r1_watch.config import Settings
    from r1_watch.outbox import MAX_STILL_BYTES
    from r1_watch.pipeline import MAX_B64_CHARS

    mib = 1024 * 1024
    fields = Settings.__dataclass_fields__
    per_call = (
        QUEUE_HARD_BYTES
        + fields["max_message_bytes"].default
        + min(MAX_B64_CHARS, fields["max_message_bytes"].default) * 3 // 4  # the buffer sits inside the message
        + 25 * mib  # decoder of the watched camera (estimate)
        + 3 * mib  # latest-frame slot
        + RING_MAX_BYTES
        + MAX_STILL_BYTES
        + 2 * mib  # flag queue
        + 6 * mib  # samples and templates (estimate)
    )
    assert QUEUE_SOFT_BYTES < QUEUE_HARD_BYTES
    total = 12 * per_call + 1000 * mib + 230 * mib  # + baseline + one job
    assert fields["max_sockets"].default == 12
    assert per_call <= 76 * mib and total <= 0.6 * 4096 * mib
