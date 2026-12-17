"""PR 4, independent tests: presence samples, the presence-only rule, episodes, posts and stills.

Written from the brief (``pr4-watcher-presence-samples.md``), the ruling that presence timing must
not depend on speaking, and the API half's strict validators (``wire.ts``, ``r1-integrity.ts``),
which are mirrored below. Fakes and synthetic frames only; the one test on the real detector is
marked ``heavy`` like the other engine tests.
"""

from __future__ import annotations

import asyncio
import hashlib
import itertools
import json
import re
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field, replace
from typing import Any

import pytest
from fake_recall import audio_message, participant_event, video_message
from test_contracts_config_log import BOOKING, GOOD_ENV, bind_body

import r1_watch.pipeline as pipeline_mod
import r1_watch.session as session_mod
from r1_watch.api_client import ApiResponse, classify
from r1_watch.config import load_settings, presence_sample_settings
from r1_watch.contracts import FaceEveryTime, PresenceRule, parse_bind, parse_face_every_time
from r1_watch.engines import AnalysisPool
from r1_watch.media import DecodedFrame
from r1_watch.observations import Face, FaceSample
from r1_watch.pipeline import AfterCheckOut, CallPipeline, FlagOut, MapOut, PipelineDeps, PresenceStillOut, StillOut
from r1_watch.presence import PRESENCE_MAX_ABSENT_MS, PresenceOut, PresenceState, PresenceTracker, fast_absent_ms
from r1_watch.rules import FaceAbsentRule, PresenceAbsentRule, TimedSample
from r1_watch.session import LiveSession
from r1_watch.testing import (
    FakeCropper,
    FakeDecoder,
    FakeFaceAnalyser,
    FakeFaceEmbedder,
    FakeStillEncoder,
    default_bind,
    face_spec,
    fake_vad,
    fake_video_payload,
    silence_pcm,
    tone_pcm,
)
from r1_watch.watchdog import Supervisor

T0 = 1_765_000_000_000
CAND = 101
FET = FaceEveryTime("log", 200, PresenceRule())
OFF_BIND = replace(default_bind(), presence=True)
ON_BIND = replace(OFF_BIND, face_every_time=FET)
BOT = OFF_BIND.recall_bot_id
#: the synthetic candidate is established about 10 s into these calls; absences start after it
SETTLED_MS = 12_000


# ── the API half, mirrored (wire.ts / r1-integrity.ts on the PR 3 branch) ────────

_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
EPISODE_RE = re.compile(r"^[0-9]{1,6}-[0-9]{1,6}\Z")  # R1_LEXY_PRESENCE_EPISODE
MACHINE_RE = re.compile(r"^[a-z0-9]{1,32}\Z")  # R1_LEXY_PRESENCE_MACHINE
STEP1_KEYS = frozenset({"booking_id", "epoch", "seq", "face", "faces", "video", "why", "absent_ms"})
MAX_STILL_BYTES = 300 * 1024  # R1_INTEGRITY_MAX_STILL_BYTES


def _int(value: object, lo: int, hi: int) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and lo <= value <= hi


def api_presence_problems(body: dict[str, Any], *, face_mode: bool) -> list[str]:
    """``r1IntegrityPresenceSchema().strict()`` and, with the face mode on, the route's
    ``r1LexyPresenceFaceFieldsSchema``. An empty list = the API answers 200 (validation-wise)."""
    body = json.loads(json.dumps(body))  # what actually crosses the wire
    bad = [k for k in body if k not in STEP1_KEYS | {"episode", "machine"}]
    if not (isinstance(body.get("booking_id"), str) and _UUID.match(body["booking_id"])):
        bad.append("booking_id")
    if not _int(body.get("epoch"), 1, 1_000_000):
        bad.append("epoch")
    if not _int(body.get("seq"), 1, 2_000_000_000):
        bad.append("seq")
    if body.get("face") not in ("present", "absent", "unknown"):
        bad.append("face")
    if not _int(body.get("faces"), 0, 32):
        bad.append("faces")
    if body.get("video") not in ("on", "stalled", "unknown"):
        bad.append("video")
    if body.get("why") not in ("ok", "speaker_view", "lag", "stalled"):
        bad.append("why")
    if not _int(body.get("absent_ms"), 0, 86_400_000):
        bad.append("absent_ms")
    if face_mode:
        if "episode" in body and not (isinstance(body["episode"], str) and EPISODE_RE.match(body["episode"])):
            bad.append("episode")
        if "machine" in body and not (isinstance(body["machine"], str) and MACHINE_RE.match(body["machine"])):
            bad.append("machine")
    return bad


def api_still_url_problems(body: dict[str, Any]) -> list[str]:
    """``r1LexyPresenceStillUrlSchema().strict()``."""
    bad = [k for k in body if k not in ("booking_id", "epoch", "episode", "bytes", "sha256")]
    bad += [k for k in ("booking_id", "epoch", "episode", "bytes", "sha256") if k not in body]
    if not (isinstance(body.get("booking_id"), str) and _UUID.match(body["booking_id"])):
        bad.append("booking_id")
    if not _int(body.get("epoch"), 1, 1_000_000):
        bad.append("epoch")
    if not (isinstance(body.get("episode"), str) and EPISODE_RE.match(body["episode"])):
        bad.append("episode")
    if not _int(body.get("bytes"), 1, MAX_STILL_BYTES):
        bad.append("bytes")
    if not (isinstance(body.get("sha256"), str) and re.fullmatch(r"[0-9a-f]{64}", body["sha256"])):
        bad.append("sha256")
    return bad


def api_still_done_problems(body: dict[str, Any]) -> list[str]:
    """``r1LexyPresenceStillDoneSchema().strict()``."""
    bad = [k for k in body if k not in ("booking_id", "epoch", "episode")]
    if not (isinstance(body.get("booking_id"), str) and _UUID.match(body["booking_id"])):
        bad.append("booking_id")
    if not _int(body.get("epoch"), 1, 1_000_000):
        bad.append("epoch")
    if not (isinstance(body.get("episode"), str) and EPISODE_RE.match(body["episode"])):
        bad.append("episode")
    return bad


#: the bind's block exactly as the PR 3 bind route builds it (R1_LEXY_PRESENCE_RULE)
API_BLOCK: dict[str, Any] = {
    "mode": "log",
    "presence_ms": 200,
    "presence_rule": {"interval_ms": 200, "absent_s": 1.4, "absent_ratio": 1.0, "min_frame_coverage": 0.75, "end_hits": 5, "end_window": 6},
}


# ── the presence rule on its own (a table over time) ───────────────────────────


def presence_rule(**over: Any) -> FaceAbsentRule:
    r = replace(PresenceRule(), **over)
    # ruling D4 (2026-12-18): the presence rule is its own class; the flag rule stays as it was
    return PresenceAbsentRule(
        {"absent_s": r.absent_s, "absent_ratio": r.absent_ratio, "min_frame_coverage": r.min_frame_coverage},
        CAND,
        lambda: "candidate",
        lambda: "presence",
        interval_ms=r.interval_ms,
        end_hits=r.end_hits,
        end_window=r.end_window,
    )


def timed(t_ms: int, faces: int) -> TimedSample:
    face = Face(0.5, 0.45, 0.2, 0.3, 0.95, 200.0)
    return TimedSample(FaceSample(t_ms, (face,) * faces, True, 1280, 720), faces)


def drive(rule: FaceAbsentRule, samples: list[tuple[int, int]]) -> list[tuple[int, str, int, Any]]:
    """(sample time, kind, episode start, ended_by) for every event."""
    out = []
    for t, faces in samples:
        for ev in rule.on_sample(timed(t, faces)):
            out.append((t, ev.kind, ev.episode.started_ms, ev.episode.measured.get("ended_by")))
    return out


def every(start: int, stop: int, step: int = 200) -> range:
    return range(start, stop, step)


@pytest.mark.parametrize("phase", [0, 50, 100, 150])
def test_rule_clean_leave_starts_at_exactly_1_4_s_of_samples_never_earlier(phase: int) -> None:
    rule = presence_rule()
    leave = 10_000 + phase
    events = drive(rule, [(t, 0 if t >= leave else 1) for t in every(phase, 20_000 + phase)])
    assert events == [(leave + 1_400, "start", leave, None)]


@pytest.mark.parametrize("spacing,fires", [(200, True), (250, True), (300, False), (400, False), (600, False)])
def test_rule_needs_three_quarters_of_the_expected_samples(spacing: int, fires: bool) -> None:
    """1.4 s at 200 ms expects 7 samples; coverage 0.75 needs 6 of them (5 of 7 = 0.71 is short)."""
    rule = presence_rule()
    events = drive(rule, [(t, 0 if t >= 10_000 else 1) for t in every(0, 40_000, spacing)])
    assert bool(events) is fires
    if fires:
        assert events[0][1] == "start" and events[0][2] == 10_000


def test_rule_ratio_one_any_face_sample_in_the_window_blocks_a_start() -> None:
    """A face in one sample of every 1.4 s never lets the rule start."""
    rule = presence_rule()
    samples = [(t, 1 if t < 10_000 or t % 1_200 == 0 else 0) for t in every(0, 60_000)]
    assert drive(rule, samples) == []


@pytest.mark.parametrize("pattern", [(1, 0), (0, 1), (1, 1, 0), (1, 0, 0), (0, 0, 1, 1), (1, 0, 0, 0, 0, 0)])
def test_rule_flicker_never_starts_and_never_ends_anything(pattern: tuple[int, ...]) -> None:
    rule = presence_rule()
    samples = [(t, pattern[i % len(pattern)]) for i, t in enumerate(every(0, 120_000))]
    assert drive(rule, samples) == []


def _open_rule() -> tuple[FaceAbsentRule, int]:
    rule = presence_rule()
    events = drive(rule, [(t, 0 if t >= 2_000 else 1) for t in every(0, 4_000)])
    assert [e[1] for e in events] == ["start"] and rule.open is not None
    return rule, 4_000


@pytest.mark.parametrize("bits", list(itertools.product((0, 1), repeat=6)))
def test_rule_end_is_five_of_the_last_six_in_every_arrangement(bits: tuple[int, ...]) -> None:
    """Every arrangement of six samples after an open episode, against a reference model of
    "5 of the last 6 samples have a face; the end time is the first face in those six"."""
    rule, t0 = _open_rule()
    times = [t0 + 200 * i for i in range(6)]
    events = drive(rule, list(zip(times, bits, strict=True)))
    history = [0] * 6 + list(bits)  # the samples before were all face-less
    expected = None
    for i in range(6, len(history)):
        window = history[i - 5 : i + 1]
        if sum(window) >= 5:
            first = next(k for k, has in enumerate(window) if has)
            expected = (times[i - 6], "end", 2_000, "face_back", times[i - 6 - 5 + first])
            break
    if expected is None:
        assert events == [] and rule.open is not None
    else:
        assert len(events) == 1
        at, kind, started, ended_by = events[0]
        assert (at, kind, started, ended_by) == expected[:4]
        assert rule.open is None


def test_rule_four_of_six_never_ends_but_the_flag_rule_defaults_stay_four_of_five() -> None:
    rule, t0 = _open_rule()
    assert drive(rule, [(t0 + 200 * i, b) for i, b in enumerate((1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0))]) == []
    flag = FaceAbsentRule({"absent_s": 5, "absent_ratio": 0.9, "min_frame_coverage": 0.7}, CAND, lambda: "candidate", lambda: "x")
    assert (flag._end_hits, flag._end_window, flag._interval) == (4, 5, 500)
    drive(flag, [(t, 0) for t in every(0, 8_000, 500)])
    assert flag.open is not None
    assert [e[1] for e in drive(flag, [(8_000 + 500 * i, 1) for i in range(4)])] == ["end"]


def test_rule_face_back_for_0_4_s_then_gone_again_keeps_one_episode() -> None:
    rule, t0 = _open_rule()
    samples = [(t, 1 if t0 + 1_000 <= t < t0 + 1_400 else 0) for t in every(t0, t0 + 20_000)]
    assert drive(rule, samples) == []
    assert rule.open is not None and rule.open.started_ms == 2_000


def test_rule_face_back_long_enough_then_gone_again_is_a_second_episode() -> None:
    rule, t0 = _open_rule()
    back, gone_again = t0 + 1_000, t0 + 3_000
    samples = [(t, 1 if back <= t < gone_again else 0) for t in every(t0, t0 + 10_000)]
    events = drive(rule, samples)
    assert events == [(back + 800, "end", 2_000, "face_back"), (gone_again + 1_400, "start", gone_again, None)]


def test_rule_long_absence_is_one_episode_and_its_memory_is_bounded() -> None:
    rule, t0 = _open_rule()
    events = drive(rule, [(t, 0) for t in every(t0, t0 + 3_600_000)])
    assert events == [] and rule.open is not None and rule.open.started_ms == 2_000
    # 60 s of history plus the window, at one sample per 200 ms
    assert len(rule._samples) <= 60_000 // 200 + 8


def test_rule_camera_off_ends_and_frames_back_without_a_face_start_a_new_episode() -> None:
    rule, t0 = _open_rule()
    assert drive(rule, [(t, 0) for t in every(t0, t0 + 1_000)]) == []
    last = t0 + 800
    ends = rule.on_tick(last + 2_200, camera_on=False)
    assert [(e.kind, e.episode.measured["ended_by"]) for e in ends] == [("end", "camera_off")]
    resume = last + 3_000
    events = drive(rule, [(t, 0) for t in every(resume, resume + 3_000)])
    assert events == [(resume + 1_400, "start", resume, None)]


# ── the pipeline with fakes ─────────────────────────────────────────────────────


class RecAnalyser(FakeFaceAnalyser):
    """The fake analyser, recording (frame time, crop?, detector-only?, frame width) per call."""

    def __init__(self) -> None:
        super().__init__()
        self.log: list[tuple[int, bool, bool, int]] = []

    def analyse(self, frame: DecodedFrame, crop_box: Any, detector_only: bool = False) -> FaceSample:
        self.log.append((frame.t_ms, crop_box is not None, detector_only, frame.width))
        return super().analyse(frame, crop_box, detector_only)


class Ids:
    def __init__(self) -> None:
        self.n = 0

    def __call__(self) -> str:
        self.n += 1
        return f"00000000-0000-4000-8000-{self.n:012d}"


class EvalRec:
    capped = False

    def __init__(self) -> None:
        self.frames: list[tuple[int, int]] = []

    def frame(self, pid: int, frame: DecodedFrame) -> None:
        self.frames.append((pid, frame.t_ms))

    def event(self, *_a: Any) -> None:
        return None

    def audio(self, *_a: Any) -> None:
        return None

    def close(self) -> None:
        return None


class MonoDecoder(FakeDecoder):
    """Frames stamped with a monotonic clock that runs with media time (``mono_s`` = 5000 s at T0)."""

    def decode(self, data: bytes, t_ms: int) -> list[DecodedFrame]:
        return [replace(f, mono_s=5_000.0 + (f.t_ms - T0) / 1000) for f in super().decode(data, t_ms)]


@dataclass
class Run:
    pipe: CallPipeline
    outs: list[tuple[int, Any]]
    analyser: Any
    ids: Ids
    evals: EvalRec
    taps: list[tuple[int, int, Any]]
    identity: list[tuple[int, int, bool, int]]
    errors: int = 0
    cropper: Any = None
    embedder: Any = None
    extra: dict = field(default_factory=dict)


def build(
    bind: Any,
    presence_ms: int | None,
    *,
    analyser: Any = None,
    pool: Any = None,
    timeout_s: float = 1.0,
    identity: bool = True,
    decoder: Any = FakeDecoder,
) -> Run:
    analyser = analyser if analyser is not None else RecAnalyser()
    ids, evals = Ids(), EvalRec()
    taps: list[tuple[int, int, Any]] = []
    cropper, embedder = (FakeCropper(), FakeFaceEmbedder()) if identity else (None, None)
    deps = PipelineDeps(
        ids=ids,
        vad=fake_vad(),
        face_pool=pool if pool is not None else AnalysisPool([analyser]),
        decoder_factory=decoder,
        still_encoder=FakeStillEncoder(),
        analysis_timeout_s=timeout_s,
        face_cropper=cropper,
        face_embedder=embedder,
        eval_capture=evals,
        frame_tap=lambda pid, frame, excl: taps.append((pid, frame.t_ms, excl)),
        presence_sample_ms=presence_ms,
    )
    outs: list[tuple[int, Any]] = []
    pipe = CallPipeline(bind, deps, lambda o: outs.append((pipe.media_now or 0, o)))
    seen: list[tuple[int, int, bool, int]] = []
    real = pipe.identity.on_face_sample

    def on_face_sample(pid: int, role: Any, frame: DecodedFrame, sample: FaceSample, faces_in_view: int) -> Any:
        seen.append((pid, frame.t_ms, sample.full_frame, len(sample.faces)))
        return real(pid, role, frame, sample, faces_in_view)

    pipe.identity.on_face_sample = on_face_sample  # type: ignore[method-assign]
    return Run(pipe, outs, analyser, ids, evals, taps, seen, cropper=cropper, embedder=embedder)


def feed(run: Run, messages: Iterator[dict[str, Any]], *, lag_ms: int = 300, finish: bool = True) -> Run:
    pipe = run.pipe
    last = None
    for msg in messages:
        try:
            pipe.handle(msg, (pipe.media_now or T0) + lag_ms)
        except Exception:  # noqa: BLE001 - the session counts these; here they are counted too
            run.errors += 1
        if pipe.media_now is not None and (last is None or pipe.media_now - last >= 200):
            try:
                pipe.tick(pipe.media_now + lag_ms)
            except Exception:  # noqa: BLE001
                run.errors += 1
            last = pipe.media_now
    if finish:
        pipe.finish()
    return run


FacesAt = Callable[[int], list[dict[str, Any]]]


def gone(*spans: tuple[int, int], faces: int = 1) -> FacesAt:
    """Faces in view at media offset ``rel`` ms: none inside the spans, else ``faces``."""

    def at(rel: int) -> list[dict[str, Any]]:
        if any(a <= rel < b for a, b in spans):
            return []
        return [face_spec(cx=0.3 + 0.4 * k, h=0.3) for k in range(faces)] if faces > 1 else [face_spec()]

    return at


def call(
    seconds: float,
    faces_at: FacesAt,
    *,
    fps: int = 10,
    speaking: bool = False,
    video_gap: tuple[int, int] | None = None,
    pid: int = CAND,
    other: int | None = None,
) -> Iterator[dict[str, Any]]:
    """One candidate (and optionally another participant with its own small camera). ``speaking``
    talks the whole call (0.8 s voice, 0.2 s pause), so an answer stays open and crops run."""
    yield participant_event(BOT, "join", pid, T0)
    if other is not None:
        yield participant_event(BOT, "join", other, T0)
    step = 1000 // fps
    for i in range(int(seconds * 1000) // step):
        rel = i * step
        t = T0 + rel
        if video_gap is None or not video_gap[0] <= rel < video_gap[1]:
            yield video_message(BOT, pid, t, fake_video_payload(faces=faces_at(rel), key=i % (fps * 2) == 0))
        if other is not None:
            yield video_message(BOT, other, t, fake_video_payload(640, 360, faces=[face_spec()], key=i % (fps * 2) == 0))
        voiced = speaking and rel % 1000 < 800
        yield audio_message(BOT, pid, t, tone_pcm(step) if voiced else silence_pcm(step))
    yield participant_event(BOT, "leave", pid, T0 + int(seconds * 1000))


def presences(run: Run) -> list[tuple[int, PresenceOut]]:
    return [(at - T0, o) for at, o in run.outs if isinstance(o, PresenceOut)]


def episode_edges(run: Run) -> list[tuple[int, str, str | None, bool]]:
    """(published at, face, episode, ended) of the rule-driven outs (those with an episode, or
    without one past the id cap: every absent and every ending present)."""
    return [(at, o.state.face, o.episode, o.episode_ended) for at, o in presences(run) if o.state.face == "absent" or o.episode_ended]


def not_presence(run: Run) -> list[Any]:
    return [o for _at, o in run.outs if not isinstance(o, (PresenceOut, PresenceStillOut))]


def flag_view(run: Run) -> list[tuple[int, Any]]:
    return [(at, o) for at, o in run.outs if isinstance(o, (FlagOut, StillOut, AfterCheckOut, MapOut))]


def _without(fields: dict[str, int], *keys: str) -> dict[str, int]:
    return {k: v for k, v in fields.items() if k not in keys}


def test_pipeline_clean_leave_and_return_publish_once_each_with_the_first_episode() -> None:
    leave, back = 20_000, 30_000
    run = feed(build(ON_BIND, 200), call(40, gone((leave, back))))
    assert episode_edges(run) == [(leave + 1_400, "absent", "1-1", False), (back + 700, "present", "1-1", True)]
    absent = next(o for _at, o in presences(run) if o.state.face == "absent")
    assert absent.state == PresenceState("absent", 0, "on", "ok") and absent.started_media_ms == T0 + leave
    # nothing says absent before the rule does (the face-less samples between say nothing)
    assert all(o.state.face != "absent" for at, o in presences(run) if at < leave + 1_400)
    assert run.pipe.presence_episodes == 1 and run.errors == 0


def test_pipeline_face_back_for_0_4_s_is_not_a_return() -> None:
    run = feed(build(ON_BIND, 200), call(40, gone((20_000, 25_000), (25_400, 32_000))))
    edges = episode_edges(run)
    assert [e[1:] for e in edges] == [("absent", "1-1", False), ("present", "1-1", True)]
    assert edges[1][0] >= 32_000  # the 0.4 s face did not end it
    assert run.pipe.presence_episodes == 1


def test_pipeline_long_absence_is_one_episode_with_absent_ms_from_the_watcher_clocks() -> None:
    run = build(ON_BIND, 200, decoder=MonoDecoder)
    leave = 20_000
    checks: list[tuple[int, int]] = []
    pipe = run.pipe
    for msg in call(15 * 60, gone((leave, 15 * 60 * 1000))):
        pipe.handle(msg, (pipe.media_now or T0) + 300)
        if pipe.media_now is not None and (pipe.media_now - T0) % 200 == 0:
            pipe.tick(pipe.media_now + 300)
        latest = next((o for _at, o in reversed(run.outs) if isinstance(o, PresenceOut)), None)
        anchor = pipe.presence_clock.anchor
        if latest is not None and latest.state.face == "absent" and anchor is not None:
            # posted the moment its frame was decoded: absent_ms is exactly media time since the start
            checks.append((anchor[0], fast_absent_ms(latest, anchor[1]) or -1))
            # and 2.5 s of this machine's clock later, 2.5 s more
            assert fast_absent_ms(latest, anchor[1] + 2.5) == anchor[0] - (T0 + leave) + 2_500
    edges = episode_edges(run)
    assert [e[1:] for e in edges] == [("absent", "1-1", False)]
    assert checks and all(v == t - (T0 + leave) for t, v in checks)
    assert [v for _t, v in checks] == sorted(v for _t, v in checks)
    assert checks[-1][1] > 14 * 60 * 1000


def test_absent_ms_is_bounded_and_only_for_absent() -> None:
    from r1_watch.presence import PresenceClock

    clock = PresenceClock()
    clock.anchor = (T0 + 10_000, 100.0)
    absent = PresenceOut(PresenceState("absent", 0, "on", "ok"), 0, "1-1", False, T0 + 5_000, clock, True)
    assert fast_absent_ms(absent, 100.0) == 5_000
    assert fast_absent_ms(absent, 10.0**9) == PRESENCE_MAX_ABSENT_MS
    assert fast_absent_ms(absent, 0.0) == 0  # a clock going backwards never makes it negative
    present = replace(absent, state=PresenceState("present", 1, "on", "ok"))
    assert fast_absent_ms(present, 100.0) is None
    assert fast_absent_ms(replace(absent, clock=PresenceClock()), 100.0) is None


def _flicker_episodes(n: int) -> list[tuple[int, int]]:
    """``n`` absences of 2.5 s, each followed by 2.5 s of face."""
    return [(SETTLED_MS + 5_000 * k, SETTLED_MS + 5_000 * k + 2_500) for k in range(n)]


def test_many_episodes_have_unique_rising_ids_and_each_one_publishes() -> None:
    spans = _flicker_episodes(12)
    run = feed(build(ON_BIND, 200), call(SETTLED_MS / 1000 + 5 * 12 + 3, gone(*spans)))
    edges = episode_edges(run)
    starts = [e for e in edges if e[1] == "absent"]
    ends = [e for e in edges if e[3]]
    assert [e[2] for e in starts] == [f"1-{k}" for k in range(1, 13)]
    assert [e[2] for e in ends] == [f"1-{k}" for k in range(1, 13)]
    assert [s[0] - a for s, (a, _b) in zip(starts, spans, strict=True)] == [1_400] * 12
    assert run.pipe.presence_episodes == 12


def test_past_the_episode_cap_the_state_still_moves_without_an_id(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(pipeline_mod, "MAX_PRESENCE_EPISODES", 3)
    run = feed(build(replace(ON_BIND, capture=True), 200), call(SETTLED_MS / 1000 + 5 * 5 + 3, gone(*_flicker_episodes(5))))
    edges = episode_edges(run)
    assert [(e[1], e[2]) for e in edges if e[1] == "absent"] == [
        ("absent", "1-1"),
        ("absent", "1-2"),
        ("absent", "1-3"),
        ("absent", None),
        ("absent", None),
    ]
    # the face still comes back on the id-less ones, and no still is made for them
    assert len([e for e in edges if e[3]]) == 5
    assert {o.episode for _at, o in run.outs if isinstance(o, PresenceStillOut)} == {"1-1", "1-2", "1-3"}


def test_the_real_episode_cap_is_1000_per_socket() -> None:
    assert pipeline_mod.MAX_PRESENCE_EPISODES == 1000
    run = build(ON_BIND, 200)
    run.pipe.presence_episodes = 998
    feed(run, call(SETTLED_MS / 1000 + 5 * 3 + 3, gone(*_flicker_episodes(3))))
    assert [e[2] for e in episode_edges(run) if e[1] == "absent"] == ["1-999", "1-1000", None]


@pytest.mark.parametrize("epoch,first", [(999_999, "999999-1"), (1_000_000, None)])
def test_episode_ids_always_fit_the_api_pattern(epoch: int, first: str | None) -> None:
    bind = replace(ON_BIND, epoch=epoch)
    run = feed(build(bind, 200), call(30, gone((20_000, 25_000))))
    assert [e[2] for e in episode_edges(run) if e[1] == "absent"] == [first]


def test_two_faces_and_count_changes_follow_the_latest_sample_and_an_end_reports_the_count() -> None:
    def faces_at(rel: int) -> list[dict[str, Any]]:
        if 20_000 <= rel < 24_000:
            return []
        n = 2 if 15_000 <= rel < 30_000 else 1
        if rel == 16_000:  # one sample of one face inside the two-face stretch
            n = 1
        return [face_spec(cx=0.3 + 0.4 * k, h=0.3) for k in range(n)] if n > 1 else [face_spec()]

    run = feed(build(ON_BIND, 200), call(40, faces_at))
    states = [(at, o.state.face, o.state.faces) for at, o in presences(run) if o.state.face != "unknown"]
    faces_seq = [(f, n) for _at, f, n in states]
    # ruling N6 (2026-12-18): the count is not part of the agreement; the latest count is
    # published (quietly), so the one-face sample at 16.0 s shows as 1 and then 2 again
    assert faces_seq == [("present", 1), ("present", 2), ("present", 1), ("present", 2), ("absent", 0), ("present", 2), ("present", 1)]
    two_at = next(at for at, f, n in states if (f, n) == ("present", 2))
    assert 15_000 <= two_at <= 15_500  # N6: the first two-face sample, no agreement needed
    end = next(o for _at, o in presences(run) if o.episode_ended)
    assert end.state.faces == 2


def test_video_stall_mid_episode_then_no_face_starts_a_new_episode() -> None:
    """Video stops 3 s (audio goes on): the rule ends on camera off without a word, the wall tick
    says stalled, and frames back with no face open a NEW episode 1.4 s later (never silence)."""
    run = feed(build(ON_BIND, 200), call(40, gone((20_000, 40_000)), video_gap=(23_000, 26_000)))
    seq = [(at, o.state.face, o.state.why, o.episode) for at, o in presences(run) if at >= 20_000]
    assert seq[0] == (21_400, "absent", "ok", "1-1")
    assert seq[1][1:3] == ("unknown", "stalled") and 23_000 < seq[1][0] <= 25_500
    assert seq[2] == (27_400, "absent", "ok", "1-2")
    assert not any(o.episode_ended for _at, o in presences(run))


def test_camera_off_mid_episode_publishes_no_return_and_releases_the_episode() -> None:
    run = feed(build(ON_BIND, 200), call(40, gone((20_000, 40_000)), video_gap=(23_000, 40_000)), finish=False)
    seq = [(at, o.state.face, o.state.why, o.episode) for at, o in presences(run) if at >= 20_000]
    assert [s[1:3] for s in seq] == [("absent", "ok"), ("unknown", "stalled")]
    person = run.pipe._people[CAND]
    assert person.presence_rule is not None and person.presence_rule.open is None
    assert seq[1][3] is None  # the stalled post no longer carries the ended episode


def test_whole_socket_stall_mid_episode_then_no_face_is_absent_again_not_silence() -> None:
    """Every stream stops (no media time): the rule cannot see the camera go off, the wall tick
    says stalled; when frames come back without a face, absent is published again."""
    run = build(ON_BIND, 200)
    pipe = run.pipe
    msgs = list(call(40, gone((20_000, 40_000))))
    cut = next(i for i, m in enumerate(msgs) if m["event"] == "video_separate_h264.data" and _t(m) >= T0 + 23_000)
    feed(run, iter(msgs[:cut]), finish=False)
    wall = pipe.media_now + 300  # type: ignore[operator]
    for k in range(1, 26):  # 5 s of wall ticks with no media at all
        pipe.tick(wall + 200 * k)
    resume = next(i for i, m in enumerate(msgs) if m["event"] == "video_separate_h264.data" and _t(m) >= T0 + 28_000)
    feed(run, iter(msgs[resume:]))
    seq = [(at, o.state.face, o.state.why) for at, o in presences(run) if at >= 20_000]
    assert seq[0][1] == "absent" and ("unknown", "stalled") in [s[1:] for s in seq]
    stalled_i = next(i for i, s in enumerate(seq) if s[2] == "stalled")
    after = [s for s in seq[stalled_i + 1 :] if s[1] == "absent"]
    assert after and after[0][0] <= 28_000 + 1_400


def _t(msg: dict[str, Any]) -> int:
    from fake_recall import message_time_ms

    t = message_time_ms(msg)
    assert t is not None
    return t


def test_no_presence_sample_before_the_candidate_is_known() -> None:
    analyser = RecAnalyser()
    run = build(ON_BIND, 200, analyser=analyser)
    known_at: list[int] = []
    real = analyser.analyse

    def analyse(frame: DecodedFrame, crop_box: Any, detector_only: bool = False) -> FaceSample:
        if detector_only:
            known_at.append(-1 if run.pipe.tracker.candidate_id is None else frame.t_ms)
        return real(frame, crop_box, detector_only)

    analyser.analyse = analyse  # type: ignore[method-assign]
    feed(run, call(30, gone((20_000, 25_000))))
    assert known_at and -1 not in known_at
    assert min(known_at) - T0 >= 5_000  # the candidate is not known in the first seconds
    assert run.pipe.presence_samples == analyser.detector_only


def test_no_presence_sample_of_any_other_camera() -> None:
    from r1_watch.contracts import CandidateMapRow

    rows = (CandidateMapRow(CAND, "candidate", "rule", T0), CandidateMapRow(202, "other", "rule", T0))
    bind = replace(ON_BIND, candidate_map=rows)
    analyser = RecAnalyser()
    run = feed(build(bind, 200, analyser=analyser), call(30, gone((20_000, 25_000)), other=202))
    assert run.pipe.tracker.candidate_id == CAND
    assert analyser.detector_only > 0
    assert {w for _t, _c, det, w in analyser.log if det} == {1280}  # never the other participant's camera
    assert [e[1:] for e in episode_edges(run)] == [("absent", "1-1", False), ("present", "1-1", True)]


def test_a_rebind_without_presence_stops_samples_and_releases_the_episode_silently() -> None:
    run = build(ON_BIND, 200)
    pipe = run.pipe
    msgs = list(call(40, gone((20_000, 40_000))))
    cut = next(i for i, m in enumerate(msgs) if _t(m) >= T0 + 22_000)
    feed(run, iter(msgs[:cut]), finish=False)
    assert pipe.presence.published is not None and pipe.presence.published.face == "absent"
    before = len(presences(run))
    pipe.update_bind(replace(ON_BIND, presence=False))
    calls = run.analyser.detector_only
    feed(run, iter(msgs[cut:]))
    assert len(presences(run)) == before
    assert run.analyser.detector_only == calls
    assert pipe._people.get(CAND) is None or pipe._people[CAND].presence_rule is None


def test_presence_samples_read_the_slot_by_peek_and_feed_nothing_else() -> None:
    """Every detector-only call is on a frame the slot still holds afterwards; the flag path's
    analysed frames, crops, identity inputs, evaluation frames and frame taps never see them."""
    run = build(ON_BIND, 200)
    pipe = run.pipe
    held: list[bool] = []
    real = pipe._presence_sample

    def spy(person: Any, frame: DecodedFrame, wall_ms: int, fast: int) -> None:
        real(person, frame, wall_ms, fast)
        # ruling D1 (2026-12-18): on a frame that also gets a crop, the crop runs first and takes
        # the frame; the presence check never takes one itself
        cropped = any(t == frame.t_ms and crop for t, crop, det, _w in run.analyser.log if not det)
        held.append(cropped or person.streams["webcam"].slot.peek() is frame)

    pipe._presence_sample = spy  # type: ignore[method-assign]
    feed(run, call(30, gone((20_000, 25_000)), speaking=True))
    assert held and all(held)
    det_times = {t for t, _crop, det, _w in run.analyser.log if det}
    full_times = {t for t, crop, det, _w in run.analyser.log if not det and not crop}
    assert det_times and not det_times & full_times
    # identity sees whole frames only from full samples (crops share frames with presence checks)
    assert not det_times & {t for _pid, t, full, _n in run.identity if full}
    assert not det_times & {t for _pid, t, _e in run.taps}


# ── independence from the flag path: off and on, same input, same everything ──


def _flag_cap_faces() -> FacesAt:
    return gone(*[(SETTLED_MS + 9_000 * k, SETTLED_MS + 9_000 * k + 6_000) for k in range(5)])


SCENARIOS: dict[str, tuple[float, FacesAt, bool]] = {
    "quiet": (60, gone((20_000, 27_000), (40_000, 41_000)), False),
    "answer_with_crops": (60, gone((20_000, 27_000), (40_000, 41_000)), True),
    "flag_cap": (60, _flag_cap_faces(), True),
}


@pytest.mark.parametrize("scenario", sorted(SCENARIOS))
def test_flags_and_everything_the_rules_see_are_identical_with_presence_on(scenario: str, monkeypatch: pytest.MonkeyPatch) -> None:
    seconds, faces_at, speaking = SCENARIOS[scenario]
    if scenario == "flag_cap":
        monkeypatch.setattr(pipeline_mod, "MAX_EPISODES_PER_RULE", 2)
    bind_off = replace(OFF_BIND, capture=True)
    bind_on = replace(bind_off, face_every_time=FET)
    off = feed(build(bind_off, None), call(seconds, faces_at, speaking=speaking))
    on = feed(build(bind_on, 200), call(seconds, faces_at, speaking=speaking))
    assert on.pipe.presence_samples > 0 and on.pipe.presence_episodes >= 1
    if scenario == "flag_cap":
        starts = [o for o in not_presence(off) if isinstance(o, FlagOut) and o.kind == "start" and o.episode.rule_id == "face_absent"]
        assert len(starts) == 2 and on.pipe.presence_episodes == 5  # the flag cap bit; presence did not
    assert flag_view(on) == flag_view(off)  # flags (ids, times, measured), stills, after-checks, map writes
    assert not_presence(on) == not_presence(off)
    assert on.ids.n == off.ids.n  # the presence rule never takes a flag id
    assert on.identity == off.identity
    assert on.evals.frames == off.evals.frames
    assert on.taps == off.taps
    assert on.pipe.frames_analysed == off.pipe.frames_analysed
    assert on.analyser.crops == off.analyser.crops
    assert on.analyser.calls - on.analyser.detector_only == off.analyser.calls
    assert on.cropper.calls == off.cropper.calls and on.embedder.calls == off.embedder.calls
    # every existing health counter but busy time (presence busy time is added to it by design)
    assert _without(on.pipe.health_fields(), "busy_ms") == _without(off.pipe.health_fields(), "busy_ms")
    for name in ("frames_decoded", "frames_skipped", "stale_frames", "invalid_messages", "max_gap_ms"):
        assert getattr(on.pipe, name) == getattr(off.pipe, name), name
    # the flag rules' own counts and caps at the end are the same
    assert on.pipe._episodes == off.pipe._episodes and on.pipe._capped == off.pipe._capped
    if scenario == "flag_cap":
        assert "face_absent" in on.pipe._capped
    assert on.errors == off.errors == 0


@pytest.mark.parametrize("absent", [False, True])
def test_off_by_any_condition_is_step_one_exactly(absent: bool) -> None:
    faces_at = gone((20_000, 30_000)) if absent else gone()
    ref = feed(build(OFF_BIND, None), call(40, faces_at))
    variants = [
        (ON_BIND, None),  # setting off
        (OFF_BIND, 200),  # no block in the bind
        (replace(ON_BIND, presence=False), 200),  # presence off
        (replace(ON_BIND, video=False), 200),  # speaker view
    ]
    for bind, ms in variants:
        run = feed(build(bind, ms), call(40, faces_at))
        assert run.pipe.presence_fast_ms is None
        if bind.presence and bind.video:
            assert [o for _at, o in run.outs] == [o for _at, o in ref.outs]
        assert run.analyser.detector_only == 0 and run.pipe.presence_samples == 0
        assert not any(isinstance(o, PresenceOut) and (o.fast or o.episode is not None) for _at, o in run.outs)
        assert not any(isinstance(o, PresenceStillOut) for _at, o in run.outs)


# ── timing does not depend on speaking ──────────────────────────────────────────


@pytest.mark.parametrize("leave", [20_000, 20_100, 20_300, 20_450])
def test_leave_and_return_times_are_the_same_while_the_candidate_speaks(leave: int) -> None:
    back = leave + 9_000
    quiet = feed(build(ON_BIND, 200), call(40, gone((leave, back))))
    talk = feed(build(ON_BIND, 200), call(40, gone((leave, back)), speaking=True))
    assert talk.analyser.crops > 100 and quiet.analyser.crops == 0
    assert episode_edges(talk) == episode_edges(quiet)
    q = episode_edges(quiet)
    assert 1_400 <= q[0][0] - leave <= 1_400 + 300  # the first face-less sample is at most one frame gap late
    assert 600 <= q[1][0] - back <= 1_200
    assert talk.pipe.presence_samples == quiet.pipe.presence_samples


def test_presence_checks_run_on_their_own_200_ms_schedule_in_both_cases() -> None:
    for speaking in (False, True):
        run = feed(build(ON_BIND, 200), call(30, gone(), speaking=speaking))
        rule_times = sorted({t for t, crop, _det, _w in run.analyser.log if not crop})
        after = [t - T0 for t in rule_times if t - T0 >= SETTLED_MS]
        gaps = [b - a for a, b in itertools.pairwise(after)]
        assert gaps and max(gaps) <= 300 and min(gaps) >= 100, speaking


class SaturatedPool:
    """Stands in for a pool whose analysers are all busy with other calls: every call waits the
    timeout and gets nothing."""

    size = 1

    def __init__(self) -> None:
        self.calls: list[tuple[int, bool]] = []

    def analyse(self, frame: DecodedFrame, crop_box: Any, timeout_s: float, *, detector_only: bool = False) -> tuple[None, int]:
        self.calls.append((frame.t_ms, detector_only))
        return None, 0


def test_a_fully_saturated_pool_adds_no_presence_work_and_changes_no_flag() -> None:
    """Every analysis times out: no full sample ever lands, so (as before PR 4) every frame is a
    full attempt and no presence check is made at all; nothing differs from the off run."""
    pool_off, pool_on = SaturatedPool(), SaturatedPool()
    off = feed(build(OFF_BIND, None, pool=pool_off, identity=False), call(30, gone((20_000, 25_000))))
    on = feed(build(ON_BIND, 200, pool=pool_on, identity=False), call(30, gone((20_000, 25_000))))
    assert not_presence(on) == not_presence(off)
    assert on.pipe.frames_skipped == off.pipe.frames_skipped and on.pipe.frames_analysed == off.pipe.frames_analysed == 0
    assert pool_on.calls == pool_off.calls and not any(d for _t, d in pool_on.calls)


class StarvedPresencePool:
    """Whole-frame and crop analyses get an analyser; every detector-only check times out (the
    pool is busy exactly when presence asks)."""

    size = 1

    def __init__(self) -> None:
        self.inner = AnalysisPool([FakeFaceAnalyser()])
        self.det: list[int] = []
        self.other = 0

    def analyse(self, frame: DecodedFrame, crop_box: Any, timeout_s: float, *, detector_only: bool = False) -> Any:
        if detector_only:
            self.det.append(frame.t_ms)
            return None, 0
        self.other += 1
        return self.inner.analyse(frame, crop_box, timeout_s)


def test_skipped_presence_checks_are_counted_never_retried_and_change_no_flag() -> None:
    faces_at = gone((20_000, 30_000))
    off = feed(build(OFF_BIND, None, identity=False), call(40, faces_at, speaking=True))
    pool = StarvedPresencePool()
    on = feed(build(ON_BIND, 200, pool=pool, identity=False), call(40, faces_at, speaking=True))
    assert on.pipe.presence_skipped == len(pool.det) > 100
    assert on.pipe.presence_samples == 0
    # a skipped check still moves the schedule on: never two checks closer than 200 ms
    assert all(b - a >= 200 for a, b in itertools.pairwise(pool.det))
    assert not_presence(on) == not_presence(off)
    assert on.pipe.frames_analysed == off.pipe.frames_analysed and pool.other == off.analyser.calls


def test_pool_timeouts_feed_nothing_and_each_skipped_check_is_counted_once() -> None:
    class FlakyPool:
        size = 1

        def __init__(self) -> None:
            self.inner = AnalysisPool([FakeFaceAnalyser()])
            self.n = 0

        def analyse(self, frame: DecodedFrame, crop_box: Any, timeout_s: float, *, detector_only: bool = False) -> Any:
            if detector_only:
                self.n += 1
                if self.n % 2 == 0:
                    return None, 0
            return self.inner.analyse(frame, crop_box, timeout_s, detector_only=detector_only)

    pool = FlakyPool()
    run = feed(build(ON_BIND, 200, pool=pool, identity=False), call(40, gone((20_000, 30_000))))
    assert run.pipe.presence_skipped == pool.n // 2
    assert run.pipe.presence_samples == pool.n - pool.n // 2
    # at 6 rule samples a second minus every other check, coverage holds and the rule still works
    assert [e[1:] for e in episode_edges(run)] == [("absent", "1-1", False), ("present", "1-1", True)]


# ── settings ────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "env,expected",
    [
        ({}, (False, 200)),
        ({"R1_WATCH_PRESENCE_SAMPLES": "on"}, (True, 200)),
        ({"R1_WATCH_PRESENCE_SAMPLES": " ON "}, (True, 200)),
        ({"R1_WATCH_PRESENCE_SAMPLES": "off"}, (False, 200)),
        ({"R1_WATCH_PRESENCE_SAMPLES": "1"}, (False, 200)),
        ({"R1_WATCH_PRESENCE_SAMPLES": "true"}, (False, 200)),
        ({"R1_WATCH_PRESENCE_SAMPLES": "onn"}, (False, 200)),
        ({"R1_WATCH_PRESENCE_SAMPLES": ""}, (False, 200)),
        ({"R1_WATCH_PRESENCE_SAMPLE_MS": "100"}, (False, 100)),
        ({"R1_WATCH_PRESENCE_SAMPLE_MS": "500"}, (False, 500)),
        ({"R1_WATCH_PRESENCE_SAMPLE_MS": " 300 "}, (False, 300)),
        ({"R1_WATCH_PRESENCE_SAMPLE_MS": ""}, (False, 200)),
        ({"R1_WATCH_PRESENCE_SAMPLE_MS": "99"}, (False, 500)),
        ({"R1_WATCH_PRESENCE_SAMPLE_MS": "0"}, (False, 500)),
        ({"R1_WATCH_PRESENCE_SAMPLE_MS": "501"}, (False, 500)),
        ({"R1_WATCH_PRESENCE_SAMPLE_MS": "-200"}, (False, 500)),
        ({"R1_WATCH_PRESENCE_SAMPLE_MS": "200ms"}, (False, 500)),
        ({"R1_WATCH_PRESENCE_SAMPLE_MS": "2e2"}, (False, 500)),
        ({"R1_WATCH_PRESENCE_SAMPLE_MS": "250.0"}, (False, 500)),
        ({"R1_WATCH_PRESENCE_SAMPLE_MS": "abc"}, (False, 500)),
    ],
)
def test_presence_settings_never_refuse_to_start(env: dict[str, str], expected: tuple[bool, int]) -> None:
    assert presence_sample_settings(env) == expected
    s = load_settings({**GOOD_ENV, **env})
    assert (s.presence_samples, s.presence_sample_ms) == expected


@pytest.mark.parametrize(
    "env_ms,presence_ms,interval_ms,expected",
    [(200, 200, 200, 200), (100, 200, 200, 200), (300, 200, 200, 300), (100, 100, 400, 400), (500, 200, 200, 500), (100, 450, 100, 450)],
)
def test_the_effective_spacing_is_the_slowest_and_the_rule_runs_at_it(
    env_ms: int, presence_ms: int, interval_ms: int, expected: int
) -> None:
    block = FaceEveryTime("say", presence_ms, PresenceRule(interval_ms=interval_ms))
    run = feed(build(replace(ON_BIND, face_every_time=block), env_ms), call(20, gone()))
    assert run.pipe.presence_fast_ms == expected
    rule = run.pipe._people[CAND].presence_rule if CAND in run.pipe._people else None
    if rule is not None:
        assert rule._interval == expected


def test_the_fallback_spacing_still_works_quiet_or_speaking() -> None:
    edges = []
    for speaking in (False, True):
        run = feed(build(ON_BIND, 500), call(40, gone((20_000, 30_000)), speaking=speaking))
        edges.append(episode_edges(run))
    assert edges[0] == edges[1]
    assert [e[1:] for e in edges[0]] == [("absent", "1-1", False), ("present", "1-1", True)]
    assert 1_400 <= edges[0][0][0] - 20_000 <= 2_000


def test_the_api_bind_block_parses_to_the_rule_it_describes() -> None:
    fet, bad = parse_face_every_time(API_BLOCK)
    assert not bad and fet == FaceEveryTime("log", 200, PresenceRule(200, 1.4, 1.0, 0.75, 5, 6))
    info = parse_bind(bind_body(presence=True, face_every_time=API_BLOCK), BOOKING)
    assert info.face_every_time == fet and not info.face_every_time_bad
    # extra keys are tolerated (PR 3 may add some later)
    fet2, bad2 = parse_face_every_time({**API_BLOCK, "x": 1, "presence_rule": {**API_BLOCK["presence_rule"], "y": 2}})
    assert fet2 == fet and not bad2
    # the edges of every bound are accepted
    edges = {"interval_ms": 500, "absent_s": 10.0, "absent_ratio": 0.5, "min_frame_coverage": 0.1, "end_hits": 20, "end_window": 20}
    assert parse_face_every_time({**API_BLOCK, "mode": "say", "presence_ms": 100, "presence_rule": edges})[0] is not None
    low = {"interval_ms": 100, "absent_s": 1.0, "absent_ratio": 1.0, "min_frame_coverage": 1.0, "end_hits": 1, "end_window": 1}
    assert parse_face_every_time({**API_BLOCK, "presence_ms": 500, "presence_rule": low})[0] is not None


def _rule_with(**over: Any) -> dict[str, Any]:
    return {**API_BLOCK, "presence_rule": {**API_BLOCK["presence_rule"], **over}}


BAD_BLOCKS: list[Any] = [
    [],
    "on",
    1,
    True,
    {},
    {**API_BLOCK, "mode": "LOG"},
    {**API_BLOCK, "mode": None},
    {k: v for k, v in API_BLOCK.items() if k != "mode"},
    {k: v for k, v in API_BLOCK.items() if k != "presence_ms"},
    {k: v for k, v in API_BLOCK.items() if k != "presence_rule"},
    {**API_BLOCK, "presence_rule": [1, 2]},
    {**API_BLOCK, "presence_ms": 99},
    {**API_BLOCK, "presence_ms": 501},
    {**API_BLOCK, "presence_ms": 200.5},
    {**API_BLOCK, "presence_ms": "200"},
    {**API_BLOCK, "presence_ms": True},
    _rule_with(interval_ms=50),
    _rule_with(interval_ms=True),
    _rule_with(absent_s=1.45),
    _rule_with(absent_s=0.9),
    _rule_with(absent_s=10.1),
    _rule_with(absent_s=float("nan")),
    _rule_with(absent_s=float("inf")),
    _rule_with(absent_s="1.4"),
    _rule_with(absent_ratio=0.49),
    _rule_with(absent_ratio=1.01),
    _rule_with(min_frame_coverage=0.09),
    _rule_with(min_frame_coverage=1.5),
    _rule_with(end_hits=0),
    _rule_with(end_hits=21),
    _rule_with(end_hits=5.5),
    _rule_with(end_window=21),
    _rule_with(end_hits=6, end_window=5),
    _rule_with(end_window=None),
    {**API_BLOCK, "presence_rule": {k: v for k, v in API_BLOCK["presence_rule"].items() if k != "end_window"}},
]


@pytest.mark.parametrize("block", BAD_BLOCKS, ids=[f"bad{i}" for i in range(len(BAD_BLOCKS))])
def test_a_bad_or_partial_block_is_ignored_whole_and_the_bind_stands(block: Any) -> None:
    assert parse_face_every_time(block) == (None, True)
    info = parse_bind(bind_body(presence=True, face_every_time=block), BOOKING)
    assert info.face_every_time is None and info.face_every_time_bad is True
    assert info.presence is True and info.epoch == 3 and info.video is True
    good = parse_bind(bind_body(presence=True), BOOKING)
    assert replace(info, face_every_time_bad=False) == good
    assert parse_face_every_time(None) == (None, False)


# ── the session: start-up logs, re-binds, shutdown (a real LiveSession) ─────────


class _Log:
    def __init__(self) -> None:
        self.lines: list[tuple[str, str, dict[str, Any]]] = []

    def info(self, event: str, **fields: Any) -> None:
        self.lines.append(("info", event, fields))

    def warn(self, event: str, **fields: Any) -> None:
        self.lines.append(("warn", event, fields))

    def error(self, event: str, **fields: Any) -> None:
        self.lines.append(("error", event, fields))

    def phases(self) -> list[tuple[str, str]]:
        return [(level, f.get("phase", "")) for level, ev, f in self.lines if ev == "r1_watch_presence"]


class _Supervisor:
    def spawn(self, coro: Any, word: str, *, loop: Any = None) -> asyncio.Task[Any]:
        return (loop or asyncio.get_running_loop()).create_task(coro)


OK = ApiResponse("ok", 200, {})
UPLOAD_HOST = "example-bucket.r2.cloudflarestorage.com"
PUT_URL = f"https://{UPLOAD_HOST}/presence?sig=x"


class FakeApi:
    """The integrity API with PR 3's presence routes, mirroring their validators and answers."""

    def __init__(
        self, *, binds: list[dict[str, Any]] | None = None, still_answers: list[Any] | None = None, face_mode: bool = True
    ) -> None:
        self.binds = list(binds or [])
        self.still_answers = list(still_answers or [])
        self.face_mode = face_mode
        self.presence_bodies: list[dict[str, Any]] = []
        self.url_bodies: list[dict[str, Any]] = []
        self.done_bodies: list[dict[str, Any]] = []
        self.puts: list[tuple[str, dict[str, Any], int]] = []
        self.in_flight = 0
        self.max_in_flight = 0
        self.put_answer = "ok"

    async def bind(self, booking_id: str, *, new_socket: bool = False, epoch: int | None = None) -> ApiResponse:
        if not self.binds:
            await asyncio.sleep(3600)
        return ApiResponse("ok", 200, self.binds.pop(0))

    async def presence(self, body: dict[str, Any]) -> ApiResponse:
        self.presence_bodies.append(body)
        problems = api_presence_problems(body, face_mode=self.face_mode)
        return OK if not problems else classify(400, {"error": "invalid_request", "field": problems[0]})

    async def presence_still_url(self, body: dict[str, Any]) -> ApiResponse:
        self.in_flight += 1
        self.max_in_flight = max(self.max_in_flight, self.in_flight)
        try:
            self.url_bodies.append(body)
            problems = api_still_url_problems(body)
            if problems:
                return classify(400, {"error": "invalid_request", "field": problems[0]})
            answer = self.still_answers.pop(0) if self.still_answers else None
            if answer == "hang":
                await asyncio.sleep(3600)
            if isinstance(answer, BaseException):
                raise answer
            if isinstance(answer, ApiResponse):
                return answer
            return classify(200, {"put_url": PUT_URL, "headers": {"content-type": "image/jpeg"}})
        finally:
            self.in_flight -= 1

    async def put_object(self, url: str, headers: dict[str, Any], data: bytes, allowed: frozenset[str]) -> str:
        self.puts.append((url, dict(headers), len(data)))
        return self.put_answer

    async def presence_still_done(self, body: dict[str, Any]) -> ApiResponse:
        self.done_bodies.append(body)
        problems = api_still_done_problems(body)
        return OK if not problems else classify(400, {"error": "invalid_request", "field": problems[0]})

    async def health(self, body: dict[str, Any]) -> ApiResponse:
        return OK

    def __getattr__(self, name: str) -> Any:
        async def anything(*_a: Any, **_k: Any) -> ApiResponse:
            return OK

        return anything


def _deps(presence_ms: int | None) -> PipelineDeps:
    return PipelineDeps(
        vad=fake_vad(),
        face_pool=AnalysisPool([FakeFaceAnalyser()]),
        decoder_factory=FakeDecoder,
        still_encoder=FakeStillEncoder(),
        analysis_timeout_s=1.0,
        presence_sample_ms=presence_ms,
    )


def _live(api: FakeApi, bind: Any, presence_ms: int | None, log: _Log, **kw: Any) -> LiveSession:
    return LiveSession(
        bind,
        deps=_deps(presence_ms),
        api=api,  # type: ignore[arg-type]
        allowed_hosts=frozenset({UPLOAD_HOST}),
        log=log,  # type: ignore[arg-type]
        request_close=lambda _c, _r: None,
        health_every_s=3600,
        supervisor=Supervisor(log),
        **kw,
    )


@pytest.mark.parametrize(
    "block,presence_ms,expected",
    [
        (API_BLOCK, 200, [("info", "samples_on")]),
        (API_BLOCK, None, []),
        ({**API_BLOCK, "mode": "shout"}, 200, [("warn", "bind_bad_face_every_time")]),
        ({**API_BLOCK, "presence_rule": {"interval_ms": 200}}, 200, [("warn", "bind_bad_face_every_time")]),
        (None, 200, []),
    ],
)
def test_session_start_logs_the_block_and_a_bad_block_never_stops_the_watcher(
    block: Any, presence_ms: int | None, expected: list[Any]
) -> None:
    async def main() -> None:
        body = bind_body(presence=True) if block is None else bind_body(presence=True, face_every_time=block)
        bind = parse_bind(body, BOOKING)
        log = _Log()
        s = _live(FakeApi(), bind, presence_ms, log, rebind_every_s=3600, machine_id="m1")
        s.start()
        await asyncio.sleep(0.05)
        assert s.status == "bound"
        await s.finish("ended")
        start_phases = [p for p in log.phases() if p[1] in ("samples_on", "bind_bad_face_every_time")]
        assert start_phases == expected
        if expected == [("info", "samples_on")]:
            line = next(f for _l, ev, f in log.lines if ev == "r1_watch_presence" and f.get("phase") == "samples_on")
            assert line == {"phase": "samples_on", "sample_ms": 200, "mode": "log"}
            summary = next(f for _l, ev, f in log.lines if ev == "r1_watch_presence" and f.get("phase") == "summary")
            assert {
                "presence_samples",
                "presence_skipped",
                "presence_busy_ms",
                "episodes",
                "stills",
                "stills_sent",
                "stills_failed",
            } <= set(summary)
        # every log value is a closed word or a number (no id, time or URL)
        for _l, ev, f in log.lines:
            if ev == "r1_watch_presence":
                assert all(
                    isinstance(v, (int, str)) and (not isinstance(v, str) or re.fullmatch(r"[a-z_]{1,40}", v)) for v in f.values()
                ), f

    asyncio.run(main())


def test_a_second_bind_changes_or_removes_the_block_and_presence_follows_it() -> None:
    # ruling (kill switch, 2026-12-18): the watcher honours the API's re-bind: a changed block
    # changes presence samples, no block stops them, and presence:false still applies
    async def main() -> None:
        first = parse_bind(bind_body(presence=True, face_every_time=API_BLOCK), BOOKING)
        other = {**API_BLOCK, "mode": "say", "presence_ms": 400, "presence_rule": {**API_BLOCK["presence_rule"], "interval_ms": 400}}
        binds = [
            bind_body(presence=True, face_every_time=other),
            bind_body(presence=True),
            bind_body(presence=False, face_every_time=API_BLOCK),
        ]
        api = FakeApi(binds=binds)
        log = _Log()
        s = _live(api, first, 200, log, rebind_every_s=0.02, machine_id="m1")
        s.start()
        seen = []
        for _ in range(200):
            await asyncio.sleep(0.01)
            if not seen or seen[-1] != (s.bind.presence, s.bind.face_every_time):
                seen.append((s.bind.presence, s.bind.face_every_time))
            if not api.binds and not s.bind.presence:
                break
        await asyncio.sleep(0.3)  # the worker thread applies the last re-bind
        other_fet = parse_bind(bind_body(presence=True, face_every_time=other), BOOKING).face_every_time
        assert [f for _p, f in seen] == [first.face_every_time, other_fet, None, first.face_every_time]
        assert s.bind.presence is False and s._pipeline.presence_fast_ms is None
        phases = [p for p in log.phases() if p[1] in ("samples_changed", "samples_off")]
        assert phases == [("info", "samples_changed"), ("info", "samples_off"), ("info", "samples_changed")]
        await s.finish("ended")

    asyncio.run(main())


def test_shutdown_with_a_still_upload_in_flight_is_clean_and_summarised() -> None:
    async def main() -> None:
        bind = replace(parse_bind(bind_body(presence=True, face_every_time=API_BLOCK, capture=True), BOOKING))
        api = FakeApi(still_answers=["hang"])
        log = _Log()
        s = _live(api, bind, 200, log, rebind_every_s=3600, machine_id="m1")
        s.start()
        s._dispatch([PresenceStillOut("3-1", b"\xff\xd8jpeg\xff\xd9"), PresenceStillOut("3-2", b"\xff\xd8jpeg2\xff\xd9")])
        await asyncio.sleep(0.05)
        assert api.in_flight == 1
        loop = asyncio.get_running_loop()
        started = loop.time()
        await asyncio.wait_for(s.finish("ended"), timeout=10)
        assert loop.time() - started < 5
        assert s._presence_still_task is not None and s._presence_still_task.done()
        summary = next(f for _l, ev, f in log.lines if ev == "r1_watch_presence" and f.get("phase") == "summary")
        assert summary["stills_sent"] == 0 and len(api.url_bodies) == 1

    asyncio.run(main())


# ── presence posts: exact JSON, validated against the API's rules ───────────────


def _post_session(machine: str | None = "e2865013b51e68", bind: Any = ON_BIND) -> LiveSession:
    s = LiveSession.__new__(LiveSession)
    s.booking_id = bind.booking_id
    s.bind = bind
    s._wall = lambda: T0 + 100_000
    s.presence_seq = 0
    s._machine_id = machine
    return s


def test_every_post_of_a_call_in_this_mode_passes_the_api_with_the_right_fields(monkeypatch: pytest.MonkeyPatch) -> None:
    run = feed(build(ON_BIND, 200, decoder=MonoDecoder), call(60, gone((20_000, 30_000), (40_000, 41_000))), finish=False)
    outs = [o for _at, o in presences(run)]
    assert all(o.fast for o in outs)
    s = _post_session()
    monkeypatch.setattr(session_mod, "presence_mono_s", lambda: 5_000.0 + 22.0)  # 22 s into the call
    bodies = [(o, s.presence_body(o, True)) for o in outs]
    for o, body in bodies:
        assert api_presence_problems(body, face_mode=True) == [], body
        assert body["machine"] == "e2865013b51e68"
        assert set(body) == STEP1_KEYS | {"machine"} | ({"episode"} if o.episode is not None else set())
    absent_body = next(b for o, b in bodies if o.state.face == "absent")
    assert absent_body == {
        "booking_id": ON_BIND.booking_id,
        "epoch": 1,
        "seq": absent_body["seq"],
        "face": "absent",
        "faces": 0,
        "video": "on",
        "why": "ok",
        "absent_ms": absent_body["absent_ms"],
        "episode": "1-1",
        "machine": "e2865013b51e68",
    }
    # the first present that ends an episode carries it once; its heartbeats do not
    end = next(o for o in outs if o.episode_ended)
    assert s.presence_body(end, True)["episode"] == "1-1"
    again = s.presence_body(end, False)
    assert "episode" not in again and again["machine"] == "e2865013b51e68" and again["face"] == "present"
    assert [b["seq"] for _o, b in bodies] == list(range(1, len(bodies) + 1))


def test_posts_in_the_stalled_and_lag_states_while_an_episode_is_open_keep_the_id() -> None:
    from r1_watch.presence import PresenceClock, PresenceTracker

    p = PresenceTracker()
    clock = PresenceClock()
    p.fast_clock = clock
    clock.anchor = (T0 + 21_400, 10.0)
    start = p.rule_start(T0, "1-7", T0 + 20_000, T0 - 1_400, clock)
    s = _post_session()
    body = s.presence_body(start, True)
    assert body["episode"] == "1-7" and body["face"] == "absent"
    p.stale(T0 + 100)
    lag = p.stale(T0 + 200)
    assert lag is not None and lag.state.why == "lag" and lag.episode == "1-7" and lag.fast
    lag_body = s.presence_body(lag, True)
    assert lag_body["episode"] == "1-7" and lag_body["absent_ms"] == 0 and api_presence_problems(lag_body, face_mode=True) == []


@pytest.mark.parametrize(
    "fly,expected",
    [
        (None, "local"),
        ("", "local"),
        ("  ", "local"),
        ("E2865013B51E68", "e2865013b51e68"),
        ("148e21ea7c0189", "148e21ea7c0189"),
        ("bad-id!", "unknown"),
        ("a" * 33, "unknown"),
        ("a" * 32, "a" * 32),
        ("machine 1", "unknown"),
    ],
)
def test_machine_comes_from_fly_machine_id_and_always_fits_the_api_pattern(fly: str | None, expected: str) -> None:
    env = dict(GOOD_ENV) if fly is None else {**GOOD_ENV, "FLY_MACHINE_ID": fly}
    machine = load_settings(env).machine_id
    assert machine == expected and MACHINE_RE.match(machine)
    s = _post_session(machine)
    out = PresenceOut(PresenceState("present", 1, "on", "ok"), None, fast=True)
    body = s.presence_body(out, True)
    assert body["machine"] == expected and api_presence_problems(body, face_mode=True) == []


def test_with_the_feature_off_posts_have_exactly_the_step_one_keys() -> None:
    for bind, ms in ((ON_BIND, None), (OFF_BIND, 200)):
        run = feed(build(bind, ms), call(40, gone((20_000, 30_000))))
        s = _post_session("m1", bind)
        bodies = [s.presence_body(o, True) for _at, o in presences(run)]
        assert bodies and all(set(b) == STEP1_KEYS for b in bodies)
        assert all(api_presence_problems(b, face_mode=False) == [] for b in bodies)
        assert {b["face"] for b in bodies} >= {"present", "absent"}


def test_the_watcher_wires_the_machine_id_into_each_socket_session() -> None:
    import inspect

    from r1_watch import server

    src = inspect.getsource(server.Watcher)
    assert "machine_id=self.settings.machine_id" in src


# ── presence stills ─────────────────────────────────────────────────────────────


def _jpeg_time(jpeg: bytes) -> int:
    m = re.search(rb"FAKEJPEG(\d+)", jpeg)
    assert m is not None
    return int(m.group(1))


def test_one_still_per_episode_nearest_one_second_after_the_start() -> None:
    spans = _flicker_episodes(4)
    run = feed(build(replace(ON_BIND, capture=True), 200), call(SETTLED_MS / 1000 + 5 * 4 + 3, gone(*spans)))
    stills = [o for _at, o in run.outs if isinstance(o, PresenceStillOut)]
    assert [s.episode for s in stills] == ["1-1", "1-2", "1-3", "1-4"]
    for still, (a, _b) in zip(stills, spans, strict=True):
        assert abs(_jpeg_time(still.jpeg) - (T0 + a + 1_000)) <= 500
    assert run.pipe.presence_stills == 4
    # never through the flag path
    assert not any(isinstance(o, StillOut) and o.detection_id == "presence" for _at, o in run.outs)


def test_no_still_without_capture_and_the_200_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    run = feed(build(ON_BIND, 200), call(SETTLED_MS / 1000 + 5 * 3 + 3, gone(*_flicker_episodes(3))))
    assert run.pipe.presence_episodes == 3 and not any(isinstance(o, PresenceStillOut) for _at, o in run.outs)
    assert pipeline_mod.MAX_PRESENCE_STILLS == 200
    monkeypatch.setattr(pipeline_mod, "MAX_PRESENCE_STILLS", 2)
    run = feed(build(replace(ON_BIND, capture=True), 200), call(SETTLED_MS / 1000 + 5 * 4 + 3, gone(*_flicker_episodes(4))))
    assert [o.episode for _at, o in run.outs if isinstance(o, PresenceStillOut)] == ["1-1", "1-2"]


class _NoOutbox:
    def put(self, *_a: Any, **_k: Any) -> None:
        raise AssertionError("a presence still went through the flag outbox")


def _still_session(api: FakeApi, *, capture: bool = True) -> LiveSession:
    s = LiveSession.__new__(LiveSession)
    s.booking_id = BOOKING
    s.bind = replace(default_bind(booking_id=BOOKING, epoch=3), presence=True, face_every_time=FET, capture=capture)
    s._api = api  # type: ignore[assignment]
    s._log = _Log()  # type: ignore[assignment]
    s._loop = asyncio.get_running_loop()
    s._supervisor = _Supervisor()  # type: ignore[assignment]
    s._tasks = []
    s._wall = lambda: 10_000
    s.outbox = _NoOutbox()  # type: ignore[assignment]
    s.stale = False
    s._closing = False
    s._allowed_hosts = frozenset({UPLOAD_HOST})
    s._presence_stills = None
    s._presence_still_wake = None
    s._presence_still_task = None
    s._presence_stills_stopped = False
    s.presence_stills_sent = 0
    s.presence_stills_failed = 0
    return s


async def _settle(n: int = 20) -> None:
    for _ in range(n):
        await asyncio.sleep(0)


JPEG = b"\xff\xd8" + b"x" * 1000 + b"\xff\xd9"


def test_a_still_goes_url_upload_done_with_bodies_the_api_accepts() -> None:
    async def main() -> None:
        api = FakeApi()
        s = _still_session(api)
        s._dispatch([PresenceStillOut("3-1", JPEG)])
        await _settle()
        assert api.url_bodies == [
            {"booking_id": BOOKING, "epoch": 3, "episode": "3-1", "bytes": len(JPEG), "sha256": hashlib.sha256(JPEG).hexdigest()}
        ]
        assert api_still_url_problems(api.url_bodies[0]) == []
        assert api.puts == [(PUT_URL, {"content-type": "image/jpeg"}, len(JPEG))]
        assert api.done_bodies == [{"booking_id": BOOKING, "epoch": 3, "episode": "3-1"}]
        assert api_still_done_problems(api.done_bodies[0]) == []
        assert (s.presence_stills_sent, s.presence_stills_failed) == (1, 0)

    asyncio.run(main())


def test_no_still_is_uploaded_when_the_bind_says_no_capture() -> None:
    async def main() -> None:
        api = FakeApi()
        s = _still_session(api, capture=False)
        s._dispatch([PresenceStillOut("3-1", JPEG)])
        await _settle()
        assert api.url_bodies == [] and s._presence_still_task is None

    asyncio.run(main())


#: (the API's answer to still-url, the watcher's outcome word, stops presence stills for the socket)
STILL_ANSWERS = [
    # ruling D6 (2026-12-18): cap_reached is its own word; no_session is retried once (its own test)
    (classify(409, {"error": "cap_reached"}), "cap_reached", False),
    (classify(409, {"error": "no_recording"}), "no_recording", False),
    (classify(409, {"error": "erased"}), "erased", True),
    (classify(409, {"error": "stale_epoch"}), "stale_epoch", True),
    (classify(404, {"error": "not_found"}), "not_found", True),
    (classify(401, None), "unauthorized", True),
    (classify(400, {"error": "invalid_request", "field": "episode"}), "invalid", False),
    (classify(500, {"error": "x"}), "transient", False),
    (classify(503, {"error": "storage_unavailable"}), "transient", False),
    (RuntimeError("boom"), "error", False),
]


@pytest.mark.parametrize(
    "answer,word,stops", STILL_ANSWERS, ids=[w + ("_stop" if s else "") + str(i) for i, (_a, w, s) in enumerate(STILL_ANSWERS)]
)
def test_each_api_answer_to_a_still_is_dropped_once_never_retried(answer: Any, word: str, stops: bool) -> None:
    async def main() -> None:
        api = FakeApi(still_answers=[answer])
        s = _still_session(api)
        s._dispatch([PresenceStillOut("3-1", JPEG)])
        await _settle()
        assert len(api.url_bodies) == 1 and api.puts == [] and api.done_bodies == []
        assert (s.presence_stills_sent, s.presence_stills_failed) == (0, 1)
        assert ("warn", "r1_watch_presence", {"phase": "still", "outcome": word}) in s._log.lines  # type: ignore[attr-defined]
        assert s._presence_stills_stopped is stops
        s._dispatch([PresenceStillOut("3-2", JPEG)])
        await _settle()
        assert len(api.url_bodies) == (1 if stops else 2)
        if not stops:
            assert s.presence_stills_sent == 1

    asyncio.run(main())


@pytest.mark.parametrize("put,word", [("refused", "put_refused"), ("transient", "put_transient")])
def test_a_failed_upload_is_dropped_and_still_done_is_not_called(put: str, word: str) -> None:
    async def main() -> None:
        api = FakeApi()
        api.put_answer = put
        s = _still_session(api)
        s._dispatch([PresenceStillOut("3-1", JPEG)])
        await _settle()
        assert len(api.puts) == 1 and api.done_bodies == []
        assert ("warn", "r1_watch_presence", {"phase": "still", "outcome": word}) in s._log.lines  # type: ignore[attr-defined]
        assert not s._presence_stills_stopped

    asyncio.run(main())


def test_a_still_over_the_api_size_limit_is_dropped_before_any_request() -> None:
    # ruling (2026-12-18): the size is checked locally; no URL is asked for an oversized still
    async def main() -> None:
        api = FakeApi()
        s = _still_session(api)
        big = b"\xff\xd8" + b"x" * MAX_STILL_BYTES + b"\xff\xd9"
        s._dispatch([PresenceStillOut("3-1", big), PresenceStillOut("3-2", JPEG)])
        await _settle(40)
        assert [b["episode"] for b in api.url_bodies] == ["3-2"]
        assert ("warn", "r1_watch_presence", {"phase": "still", "outcome": "too_big"}) in s._log.lines  # type: ignore[attr-defined]
        assert (s.presence_stills_sent, s.presence_stills_failed) == (1, 1)

    asyncio.run(main())


def test_a_slow_still_times_out_one_in_flight_four_waiting_oldest_dropped(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_STILL_TIMEOUT_S", 0.2)

    async def main() -> None:
        api = FakeApi(still_answers=["hang"])
        s = _still_session(api)
        s._dispatch([PresenceStillOut("3-1", JPEG)])
        await _settle()
        assert api.in_flight == 1
        s._dispatch([PresenceStillOut(f"3-{k}", JPEG) for k in range(2, 9)])
        await _settle()
        assert api.in_flight == 1 and len(api.url_bodies) == 1
        assert s._presence_stills is not None and len(s._presence_stills) == 4
        # 8 offered: 1 in flight, 4 waiting, the 3 oldest waiting dropped and counted
        assert s.presence_stills_failed == 3
        await asyncio.sleep(0.5)
        assert api.max_in_flight == 1
        assert [b["episode"] for b in api.url_bodies] == ["3-1", "3-5", "3-6", "3-7", "3-8"]
        assert s.presence_stills_failed == 4 and s.presence_stills_sent == 4
        assert ("warn", "r1_watch_presence", {"phase": "still", "outcome": "timeout"}) in s._log.lines  # type: ignore[attr-defined]

    asyncio.run(main())


def test_a_flood_of_failing_stills_is_bounded_never_a_storm() -> None:
    async def main() -> None:
        api = FakeApi(still_answers=[classify(503, {"error": "storage_unavailable"})] * 300)
        s = _still_session(api)
        for k in range(1, 301):
            s._dispatch([PresenceStillOut(f"3-{k}", JPEG)])
            if k % 10 == 0:
                await _settle(5)
        await _settle(200)
        assert len(api.url_bodies) <= 300  # each still is tried at most once
        assert s.presence_stills_failed == 300 and s.presence_stills_sent == 0
        assert s._presence_stills is not None and len(s._presence_stills) == 0

    asyncio.run(main())


def test_the_still_routes_make_exactly_one_http_attempt() -> None:
    from r1_watch.api_client import ApiClient

    class _Resp:
        status = 503

        async def __aenter__(self) -> _Resp:
            return self

        async def __aexit__(self, *_a: Any) -> None:
            return None

        class content:  # noqa: N801
            @staticmethod
            async def read(_n: int) -> bytes:
                return b'{"error":"storage_unavailable"}'

    class _Http:
        def __init__(self) -> None:
            self.calls: list[str] = []

        def request(self, method: str, url: str, **_k: Any) -> _Resp:
            self.calls.append(url.rsplit("/v1", 1)[1])
            return _Resp()

    async def main() -> None:
        http = _Http()

        async def no_sleep(_s: float) -> None:
            return None

        client = ApiClient("https://api.example", "s" * 40, http, sleep=no_sleep)  # type: ignore[arg-type]
        res = await client.presence_still_url({"booking_id": BOOKING})
        done = await client.presence_still_done({"booking_id": BOOKING})
        assert res.outcome == done.outcome == "transient"
        assert http.calls == ["/presence/still-url", "/presence/still-done"]

    asyncio.run(main())


# ── robustness and memory over a long call ──────────────────────────────────────


def test_a_60_minute_call_keeps_every_presence_structure_bounded() -> None:
    """60 minutes at 5 frames a second, an absence of 3 s every 30 s (about 120 episodes)."""
    spans = [(SETTLED_MS + 30_000 * k, SETTLED_MS + 30_000 * k + 3_000) for k in range(118)]
    run = build(replace(ON_BIND, capture=True), 200, identity=False)
    feed(run, call(60 * 60, gone(*spans), fps=5), finish=False)
    pipe = run.pipe
    person = pipe._people[CAND]
    assert pipe.presence_episodes == 118
    assert len(person.presence_rule._samples) <= 60_000 // 200 + 8  # type: ignore[union-attr]
    assert len(person.ring) <= 300
    assert person.presence_still is None
    ids = [o.episode for _at, o in run.outs if isinstance(o, PresenceOut) and o.state.face == "absent"]
    assert len(ids) == len(set(ids)) == 118
    assert len([o for _at, o in run.outs if isinstance(o, PresenceStillOut)]) == 118


# ── the detector-only path of the real analyser (heavy) ─────────────────────────


@pytest.mark.heavy
def test_detector_only_never_runs_the_landmarker_and_agrees_with_the_full_analysis() -> None:
    import numpy as np
    from conftest import model_dir
    from rehearsal_call import draw_faces

    from r1_watch.engines.face import MediaPipeFaceAnalyser

    class _Image:
        def __init__(self, rgb: np.ndarray) -> None:
            self.rgb = rgb

        def to_rgb(self, max_side: int) -> tuple[np.ndarray, float]:
            from PIL import Image

            h, w = self.rgb.shape[:2]
            scale = min(1.0, max_side / max(w, h))
            if scale >= 1.0:
                return self.rgb, 1.0
            img = Image.fromarray(self.rgb).resize((int(w * scale), int(h * scale)))
            return np.asarray(img), scale

        def crop_rgb(self, box: tuple[int, int, int, int], max_side: int) -> tuple[np.ndarray, float]:
            x0, y0, x1, y1 = box
            return self.rgb[y0:y1, x0:x1], 1.0

    class _Raising:
        def detect(self, *_a: Any) -> Any:
            raise AssertionError("the landmarker ran on a detector-only sample")

        def close(self) -> None:
            return None

    analyser = MediaPipeFaceAnalyser(str(model_dir()))
    analyser.warm_up()
    try:
        frames = {n: DecodedFrame(T0 + n, 640, 360, True, _Image(draw_faces(n, (640, 360)))) for n in (0, 1, 2)}
        full = {n: analyser.analyse(f, None) for n, f in frames.items()}
        real_landmarker = analyser._landmarker
        analyser._landmarker = _Raising()
        try:
            det = {n: analyser.analyse(f, None, detector_only=True) for n, f in frames.items()}
            # a crop box is ignored by the detector-only path: still the whole frame
            det_crop = analyser.analyse(frames[1], (0, 0, 64, 64), detector_only=True)
        finally:
            analyser._landmarker = real_landmarker
        from r1_watch.observations import is_present

        for n in (0, 1, 2):
            d = sum(1 for f in det[n].faces if is_present(f))
            fl = sum(1 for f in full[n].faces if is_present(f))
            assert det[n].full_frame and (det[n].src_w, det[n].src_h) == (640, 360)
            assert (d > 0) == (fl > 0), n
            assert all(f.yaw is None and f.conf is not None for f in det[n].faces)
        assert sum(1 for f in det[0].faces if is_present(f)) == 0
        assert sum(1 for f in det[1].faces if is_present(f)) >= 1
        assert det_crop.full_frame and len(det_crop.faces) == len(det[1].faces)
    finally:
        analyser.close()


# ── the tester's left-out defect tests (added once fixed) ──────────────────────

# ── D1: an exception in a new presence call disturbs the analysis ──────────────


class RaisingDetector(RecAnalyser):
    def analyse(self, frame: DecodedFrame, crop_box: Any, detector_only: bool = False) -> FaceSample:
        if detector_only:
            self.log.append((frame.t_ms, False, True, frame.width))
            raise RuntimeError("detector-only failed")
        return super().analyse(frame, crop_box)


def _boom(*_a: Any, **_k: Any) -> Any:
    raise RuntimeError("presence failed")


SITES = {
    "detector_only_analyse": None,
    "tracker_fast_sample": (PresenceTracker, "fast_sample"),
    "tracker_rule_start": (PresenceTracker, "rule_start"),
    "tracker_rule_end": (PresenceTracker, "rule_end"),
    "pipeline_presence_still_due": (pipeline_mod.CallPipeline, "_presence_still_due"),
    "pipeline_presence_tick": (pipeline_mod.CallPipeline, "_presence_tick"),
}


@pytest.mark.parametrize("site", sorted(SITES))
def test_D1_an_exception_in_any_presence_call_never_changes_what_the_rules_see(site: str, monkeypatch: pytest.MonkeyPatch) -> None:
    faces_at = gone((20_000, 30_000), (40_000, 46_000))
    bind_off = replace(OFF_BIND, capture=True)
    bind_on = replace(bind_off, face_every_time=FET)
    off = feed(build(bind_off, None), call(60, faces_at, speaking=True))
    target = SITES[site]
    analyser = RaisingDetector() if target is None else RecAnalyser()
    if target is not None:
        monkeypatch.setattr(target[0], target[1], _boom)
    on = feed(build(bind_on, 200, analyser=analyser), call(60, faces_at, speaking=True))
    assert on.errors == 0, f"{on.errors} exceptions escaped the pipeline (the session counts them as invalid messages)"
    assert [o for o in not_presence(on) if isinstance(o, FlagOut)] == [o for o in not_presence(off) if isinstance(o, FlagOut)]
    assert on.pipe.frames_analysed == off.pipe.frames_analysed
    assert on.analyser.crops == off.analyser.crops
    assert on.taps == off.taps and on.identity == off.identity


# ── D2: at 3 frames a second or fewer the presence rule never starts ───────────


@pytest.mark.parametrize("fps", [3, 2])
def test_D2_absent_is_published_at_low_frame_rates_as_step_one_did(fps: int) -> None:
    leave = 20_000
    step1 = feed(build(OFF_BIND, None), call(40, gone((leave, 30_000)), fps=fps))
    step1_absent = [at for at, o in presences(step1) if o.state.face == "absent"]
    assert step1_absent, "step 1 publishes absent at this frame rate"
    on = feed(build(ON_BIND, 200), call(40, gone((leave, 30_000)), fps=fps))
    on_absent = [at for at, o in presences(on) if o.state.face == "absent"]
    assert on_absent and on_absent[0] - leave <= 2_500, f"fast mode at {fps} fps: absent never published ({episode_edges(on)})"


# ── D3: a slow analyser makes presence checks back the call up ─────────────────


class SimClock:
    def __init__(self) -> None:
        self.ms = float(T0)


class SlowAnalyser(RecAnalyser):
    def __init__(self, clock: SimClock, cost_ms: float) -> None:
        super().__init__()
        self.clock = clock
        self.cost_ms = cost_ms

    def analyse(self, frame: DecodedFrame, crop_box: Any, detector_only: bool = False) -> FaceSample:
        self.clock.ms += self.cost_ms
        return super().analyse(frame, crop_box, detector_only)


def _run_in_real_time(bind: Any, ms: int | None, cost_ms: float, seconds: int, speaking: bool) -> tuple[Run, float]:
    """Messages arrive in real time (media time + 100 ms); the call's worker handles them one by
    one, so its wall clock is max(arrival, when it finished the previous one)."""
    clock = SimClock()
    analyser = SlowAnalyser(clock, cost_ms)
    run = build(bind, ms, analyser=analyser, pool=AnalysisPool([analyser], clock=lambda: clock.ms / 1000), identity=False)
    worst = 0.0
    last_tick = None
    for msg in call(seconds, gone((20_000, 30_000)), speaking=speaking):
        t = _t(msg)
        clock.ms = max(clock.ms, t + 100)
        if msg["event"] == "video_separate_h264.data":
            worst = max(worst, clock.ms - t)
        run.pipe.handle(msg, int(clock.ms))
        if last_tick is None or clock.ms - last_tick >= 200:
            run.pipe.tick(int(clock.ms))
            last_tick = clock.ms
    run.pipe.finish()
    return run, worst


def test_D3_a_slow_analyser_backs_the_call_up_only_with_presence_on() -> None:
    off, off_worst = _run_in_real_time(OFF_BIND, None, 150, 120, speaking=True)
    on, on_worst = _run_in_real_time(ON_BIND, 200, 150, 120, speaking=True)
    assert off_worst < 2_000
    assert on_worst < 2_000, f"with presence on the worker falls {on_worst / 1000:.1f} s behind (off: {off_worst / 1000:.1f} s)"
    assert on.pipe.stale_frames == off.pipe.stale_frames
    assert [o for o in not_presence(on) if isinstance(o, FlagOut)] == [o for o in not_presence(off) if isinstance(o, FlagOut)]


# ── D4: a single face sample is crossed when the episode start is chosen ───────


def test_D4_the_episode_starts_after_the_last_face_sample_and_fires_1_4_s_later() -> None:
    rule = presence_rule()
    samples = [(t, 0 if t >= 10_000 and t != 10_800 else 1) for t in range(0, 20_000, 200)]
    events = drive(rule, samples)
    assert events == [(11_000 + 1_400, "start", 11_000, None)], events


# ── D5: health busy_ms changes when the feature is on ──────────────────────────


def test_D5_the_existing_busy_ms_health_counter_is_unchanged() -> None:
    def run(bind: Any, ms: int | None) -> Run:
        clock = SimClock()
        analyser = SlowAnalyser(clock, 10)
        r = build(bind, ms, analyser=analyser, pool=AnalysisPool([analyser], clock=lambda: clock.ms / 1000), identity=False)
        return feed(r, call(30, gone((20_000, 25_000))))

    off, on = run(OFF_BIND, None), run(ON_BIND, 200)
    assert on.pipe.health_fields()["busy_ms"] == off.pipe.health_fields()["busy_ms"]


# ── D6 (seam): the API's cap_reached answer is not a closed outcome word ───────


def test_D6_cap_reached_is_classified_as_its_own_word() -> None:
    assert classify(409, {"error": "cap_reached"}).outcome == "cap_reached"
