"""Independent tests of the A1 review fixes (M1-M6, S1-S3, R1-R4) and the design amendments.

Written from the review findings, the coordinator's amendments and design-v2 PACKET A1, not from the
builder's code. Synthetic calls only (fake codec, fake embedders, exact test voices).
"""

from __future__ import annotations

import asyncio
import io
import json
import re
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import test_identity_a1_hub as hub_t
from conftest import INBOUND_SECRET, SERVICE_SECRET, TEST_SECRET
from test_identity_a1_contracts import API_STATS_NUMBERS, API_STATS_TIMELINES, API_STATS_WORDS, api_identity_error, api_stats_error
from test_identity_a1_hub import (
    A_HZ,
    B_HZ,
    D1_HZ,
    HELPER_HZ,
    OVER_HZ,
    UNDER_HZ,
    VOICES,
    Call,
    ends,
    live_hub,
    locked_call,
    open_by_lips,
    starts,
)
from test_identity_a1_lips import Lips, first, moving, still
from test_identity_a1_pipeline import BLOCK, BOT_PID, Part, call, drive, presence_identities, shape

import r1_watch.pipeline as pipeline_mod
import r1_watch.session as session_mod
from r1_watch import continuity as ct
from r1_watch.config import load_settings
from r1_watch.engines import AnalysisPool
from r1_watch.log import StructuredLogger
from r1_watch.pipeline import IDENTITY_STATS_MAX_BYTES, CallPipeline, FlagOut, PipelineDeps
from r1_watch.presence import IdentityState, PresenceOut, PresenceState
from r1_watch.rules import RuleEvent
from r1_watch.session import LiveSession
from r1_watch.testing import (
    FakeCropper,
    FakeDecoder,
    FakeFaceAnalyser,
    FakeFaceEmbedder,
    FakeStillEncoder,
    FakeVoiceEmbedder,
    default_bind,
    fake_vad,
)

T0 = hub_t.T0
REPO = Path(__file__).resolve().parents[3]
API_WIRE = Path("C:/tmp/lexy-vision/wt-sees-api/app/api/src/lib/r1/meet/integrity/wire.ts")
GOOD_ENV = {
    "RECALL_WEBHOOK_SECRET": TEST_SECRET,
    "R1_INTEGRITY_SERVICE_SECRET": SERVICE_SECRET,
    "R1_WATCH_INBOUND_SECRET": INBOUND_SECRET,
    "R1_WATCH_API_URL": "https://project-hello-api.fly.dev/",
    "R1_WATCH_ALLOWED_HOSTS": "example-bucket.r2.cloudflarestorage.com, us-east-1.recall.ai",
}


def deps_for(mode: str, enrol: str = "on") -> PipelineDeps:
    n = iter(range(1_000_000))
    return PipelineDeps(
        vad=fake_vad(),
        face_pool=AnalysisPool([FakeFaceAnalyser()]),
        decoder_factory=FakeDecoder,
        still_encoder=FakeStillEncoder(),
        ids=lambda: f"det-{next(n)}",
        analysis_timeout_s=1.0,
        voice_embedder=FakeVoiceEmbedder(),
        face_embedder=FakeFaceEmbedder(),
        face_cropper=FakeCropper(),
        voice_engine_word="ecapa",
        identity_live=mode,
        voice_enrol_guarded=enrol if mode != "off" else "off",
    )


def make(mode: str, *, block: Any = BLOCK, presence: bool = True, **bind_over: Any) -> tuple[CallPipeline, list[Any]]:
    bind = replace(default_bind(**bind_over), presence=presence, identity=block)
    outs: list[Any] = []
    return CallPipeline(bind, deps_for(mode), outs.append), outs


class Recorder:
    def __init__(self) -> None:
        self.lines: list[tuple[str, str, dict[str, Any]]] = []

    def warn(self, event: str, **f: Any) -> None:
        self.lines.append(("warn", event, f))

    def info(self, event: str, **f: Any) -> None:
        self.lines.append(("info", event, f))

    def error(self, event: str, **f: Any) -> None:
        self.lines.append(("error", event, f))


# ── S2 (design amendment): an invalid switch word reads off and is said once ──────────────────────


@pytest.mark.parametrize(
    "name,word", [("R1_WATCH_IDENTITY_LIVE", "identity_live"), ("R1_WATCH_VOICE_ENROL_GUARDED", "voice_enrol_guarded")]
)
@pytest.mark.parametrize("raw", ["yes", "true", "1", "say", "staff", "o n", "shadow"])
def test_an_invalid_switch_value_reads_off_and_is_named_by_its_setting_word(name: str, word: str, raw: str) -> None:
    s = load_settings({**GOOD_ENV, name: raw})
    assert getattr(s, word) == "off"
    assert s.identity_switch_bad == (word,)
    assert raw not in s.identity_switch_bad


def test_valid_switches_name_nothing() -> None:
    assert load_settings({**GOOD_ENV, "R1_WATCH_IDENTITY_LIVE": "On", "R1_WATCH_VOICE_ENROL_GUARDED": " log "}).identity_switch_bad == ()
    assert load_settings(GOOD_ENV).identity_switch_bad == ()


def test_the_start_line_names_the_switch_and_never_echoes_the_value() -> None:
    """The log rules allow closed words only (log.py: no free text), and app.py passes the setting's
    closed word and ``read_as`` only. Emitted through the real logger, the raw value never appears,
    even one that is itself a closed word."""
    src = (REPO / "app" / "r1-watch" / "r1_watch" / "app.py").read_text(encoding="utf-8")
    m = re.search(r"for (\w+) in settings\.identity_switch_bad:\s*(?:#[^\n]*\n\s*)*log\.error\(([^)]*)\)", src)
    assert m is not None, "app.py has no error line per invalid switch"
    loop_var, args = m.group(1), m.group(2)
    assert f"invalid_switch={loop_var}" in args and 'read_as="off"' in args and "env" not in args
    s = load_settings({**GOOD_ENV, "R1_WATCH_IDENTITY_LIVE": "shadow", "R1_WATCH_VOICE_ENROL_GUARDED": "Bad Value!"})
    buf = io.StringIO()
    logger = StructuredLogger(stream=buf)
    for w in s.identity_switch_bad:
        logger.error("r1_watch_started", invalid_switch=w, read_as="off")
    lines = [json.loads(x) for x in buf.getvalue().splitlines()]
    assert [(x["level"], x["event"], x["invalid_switch"], x["read_as"]) for x in lines] == [
        ("error", "r1_watch_started", "identity_live", "off"),
        ("error", "r1_watch_started", "voice_enrol_guarded", "off"),
    ]
    assert "shadow" not in buf.getvalue() and "Bad Value" not in buf.getvalue() and all("dropped" not in x for x in lines)


# ── M3: the live lip rule closes when nothing can be judged ──────────────────────────────────────


def test_an_open_lip_episode_closes_unknown_after_10_s_without_measured_lips() -> None:
    lips = Lips()
    lips.run(8, still)
    opened = first(lips.edges, "open")
    assert opened is not None
    lips.run(9, still, voiced=False)
    assert lips.rule.open, "closed before 10 s without measured lips"
    edges = lips.run(3, still, voiced=False)
    assert first(edges, "gone") is not None and first(edges, "close") is None
    assert lips.rule.word == "unknown" and not lips.rule.open


def test_reviewer_case_120_s_of_silence_ends_closed() -> None:
    lips = Lips()
    lips.run(8, still)
    lips.run(120, still, voiced=False)
    assert not lips.rule.open and lips.rule.word == "unknown"


def test_reviewer_case_60_s_of_normal_talk_with_a_100_px_face_ends_closed() -> None:
    lips = Lips()
    lips.run(8, still)
    lips.run(60, moving, px=100.0)
    assert not lips.rule.open and lips.rule.word == "unknown"


def test_still_measurable_speech_keeps_the_episode_open() -> None:
    lips = Lips()
    lips.run(8, still)
    lips.run(30, still)
    assert lips.rule.open and lips.rule.word == "still"


def test_the_lip_rule_reset_closes_gone_and_forgets_the_old_person() -> None:
    lips = Lips()
    lips.run(8, still)
    assert lips.rule.open
    n = lips.rule.episodes
    assert lips.rule.reset(lips.t) == "gone"
    assert not lips.rule.open and lips.rule.word == "unknown" and lips.rule.episodes == n
    lips.run(5, still)  # 5 s voiced after the reset: under the 6 s needed, nothing of before counts
    assert not lips.rule.open


def _lip_span(h: ct.IdentityHub, a: int, b: int | None) -> None:
    h.note_episode("lips", a, True, "lipkey")
    if b is not None:
        h.note_episode("lips", b, False, "lipkey")


def test_a_closed_lip_episode_does_not_corroborate_a_later_stretch() -> None:
    """A second voice with the visible lips MOVING (no visual corroboration of its own) after a lip
    episode that closed before it started: no voice episode."""
    call = locked_call()
    _lip_span(call.h, call.t - 20_000, call.t - 15_000)
    out = call.run(25, hz=B_HZ)
    assert not starts(out, "voice_mismatch")


def test_an_open_lip_episode_over_the_mismatching_checks_corroborates() -> None:
    call = locked_call()
    _lip_span(call.h, call.t, None)
    got = starts(call.run(15, hz=B_HZ), "voice_mismatch")
    assert len(got) == 1 and got[0].episode.measured["corr"] == "lips"


def test_a_closed_lip_episode_blocks_neither_enrolment_nor_adaptation() -> None:
    call = Call(live_hub())
    _lip_span(call.h, T0 - 30_000, T0 - 20_000)
    call.run(26, hz=A_HZ)
    assert call.h.voice_status == "done" and call.h.enrol_rejected["episode"] == 0
    call.run(30, hz=D1_HZ)
    assert call.h.voice_adapted == 1


# ── M5: the adaptation floor (0.30 - 0.05, on the median against the LOCKED template) ───────────


def test_the_floor_constants() -> None:
    assert ct.ADAPT_FLOOR_BELOW_SIM == pytest.approx(0.05)


@pytest.mark.parametrize("hz,adapts", [(D1_HZ, True), (OVER_HZ, True), (UNDER_HZ, False), (HELPER_HZ, False), (B_HZ, False)])
def test_a_drifted_voice_with_moving_lips_adapts_only_at_or_above_the_floor(hz: int, adapts: bool) -> None:
    """The candidate's face, alone, lips moving with the speech (mouthing along for a helper):
    0.28 and 0.26 adapt; 0.24, a helper at 0.15 and another voice at 0 never do, however long."""
    call = locked_call()
    call.run(120, hz=hz)
    h = call.h
    assert (h.voice_adapted >= 1) is adapts, (hz, h.voice_adapted)
    if not adapts:
        assert len(h._templates) == 1 and h._match(VOICES[hz // 10]) < 0.30


def test_the_helper_never_becomes_a_template_and_the_original_stays_first() -> None:
    call = locked_call()
    locked = call.h._templates[0].copy()
    call.run(30, hz=D1_HZ)
    call.run(120, hz=HELPER_HZ)
    assert np.allclose(call.h._templates[0], locked)
    assert all(abs(float(np.dot(t, VOICES[HELPER_HZ // 10]))) < 0.5 for t in call.h._templates)


def test_the_floor_is_on_the_median_not_single_windows() -> None:
    """Mostly the candidate's drifted voice (0.28) with short bursts of a helper (0.15): the median
    stays above the floor and the buffer adapts; mostly the helper with short drifted bursts: no."""
    mostly_own = locked_call()
    for _ in range(8):
        mostly_own.run(4, hz=D1_HZ)
        mostly_own.run(1.5, hz=HELPER_HZ)
    mostly_helper = locked_call()
    for _ in range(8):
        mostly_helper.run(4, hz=HELPER_HZ)
        mostly_helper.run(1.5, hz=D1_HZ)
    assert mostly_own.h.voice_adapted >= 1
    assert mostly_helper.h.voice_adapted == 0


# ── M6: an episode opened by one corroborating moment, then honest speech ──────────────────────


def _open_by_two_faces(call: Call, hz: int) -> None:
    got = starts(call.run(12, hz=hz, faces=2), "voice_mismatch")
    assert len(got) == 1 and got[0].episode.measured["corr"] == "faces_multiple"


def test_an_episode_from_one_corroborating_moment_ends_after_15_s_of_honest_speech() -> None:
    call = locked_call()
    _open_by_two_faces(call, D1_HZ)
    out = call.run(30, hz=D1_HZ)
    got = ends(out, "voice_mismatch")
    assert len(got) == 1, [e.kind for e in out if isinstance(e, RuleEvent)]
    assert got[0].episode.measured["ended_by"] == "voice_matches"
    assert call.h.voice_adapted >= 1  # the honest checks re-adapted (then they match: either close)


@pytest.mark.parametrize("enrol", ["off", "log"])
def test_without_guarded_enrolment_the_honest_run_still_closes_after_15_s(enrol: str) -> None:
    """R1_WATCH_IDENTITY_LIVE=on with the enrolment switch off or log (a supported setting): one
    corroborating moment, then the candidate's own voice on a new channel, one matched face, lips
    moving. The 80 % close cannot happen (0.28 < 0.30), so only the honest run can end it."""
    call = locked_call(enrol=enrol)
    _open_by_two_faces(call, D1_HZ)
    out = call.run(12, hz=D1_HZ)
    assert not ends(out, "voice_mismatch"), "closed before 15 s of honest speech"
    got = ends(call.run(48, hz=D1_HZ), "voice_mismatch")
    assert len(got) == 1, "the episode stays open for the rest of the call"
    assert got[0].episode.measured.get("honest_close") == 1


@pytest.mark.parametrize("hz,closes", [(OVER_HZ, True), (UNDER_HZ, False), (HELPER_HZ, False), (B_HZ, False)])
def test_the_honest_close_uses_the_same_floor(hz: int, closes: bool) -> None:
    call = locked_call()
    _open_by_two_faces(call, hz)
    out = call.run(60, hz=hz)
    assert bool(ends(out, "voice_mismatch")) is closes
    if not closes:
        assert call.h.voice_rule is not None and call.h.voice_rule.open is not None


def test_a_corroborating_check_restarts_the_honest_run() -> None:
    call = locked_call()
    _open_by_two_faces(call, D1_HZ)
    out = call.run(10, hz=D1_HZ)
    out += call.run(4, hz=D1_HZ, faces=2)
    out += call.run(10, hz=D1_HZ)
    assert not ends(out, "voice_mismatch"), "the run was not restarted by the corroborating check"
    assert ends(call.run(12, hz=D1_HZ), "voice_mismatch")


@pytest.mark.parametrize("kw", [{"hz": B_HZ, "lips": "still"}, {"hz": B_HZ}, {"hz": B_HZ, "who": 2}])
def test_still_lips_or_another_voice_keep_the_episode_open(kw: dict[str, Any]) -> None:
    call = locked_call()
    open_by_lips(call)
    out = call.run(60, **kw)
    assert not ends(out, "voice_mismatch")
    assert call.h.voice_rule is not None and call.h.voice_rule.open is not None


# ── S1: one embedding pass in ``log``, the cache bounded and dropped ─────────────────────────────


def test_the_cache_is_bounded_holds_vectors_and_hands_each_out_once() -> None:
    cache = ct.EmbedCache(size=8)
    for k in range(20):
        cache.put(("voice", 1, k, k + 3000, 48_000), np.full(4, k, dtype=np.float32))
    assert len(cache._items) == 8
    assert all(isinstance(v, np.ndarray) and v.ndim == 1 for v in cache._items.values())
    assert all(all(isinstance(x, (int, str)) for x in key) for key in cache._items)
    assert cache.take(("voice", 1, 19, 3019, 48_000)) is not None
    assert cache.take(("voice", 1, 19, 3019, 48_000)) is None
    assert cache.take(("voice", 1, 0, 3000, 48_000)) is None  # evicted


SCENE = [Part(0, 120), Part(120, 180, hz=330.0, lips="still"), Part(180, 240)]


def _run(mode: str, **kw: Any) -> tuple[CallPipeline, list[Any]]:
    pipe, outs = make(mode, **kw)
    drive(pipe, call(pipe.bind.recall_bot_id, SCENE, seconds=240, bot_audio=True))
    pipe.finish()
    return pipe, outs


def test_log_embeds_no_more_often_than_off() -> None:
    off, _ = _run("off")
    log, _ = _run("log")
    assert log.deps.voice_embedder.calls <= off.deps.voice_embedder.calls
    assert log.deps.voice_embedder.calls > 0


def test_log_results_are_the_same_with_and_without_the_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    with_cache, outs_a = _run("log")
    stats_a = with_cache.identity_stats()

    class NoCache(ct.EmbedCache):
        def take(self, key: tuple[object, ...]) -> np.ndarray | None:
            return None

        def put(self, key: tuple[object, ...], emb: np.ndarray) -> None:
            return None

    monkeypatch.setattr(pipeline_mod, "EmbedCache", NoCache)
    without, outs_b = _run("log")
    assert shape(outs_a) == shape(outs_b)
    stats_b = without.identity_stats()
    assert stats_a is not None and stats_b is not None
    assert {k: v for k, v in stats_a.items() if "busy" not in k} == {k: v for k, v in stats_b.items() if "busy" not in k}


def _cache_empty(pipe: CallPipeline) -> bool:
    cache = getattr(pipe, "_embed_cache", None)
    hubs = [pipe.identity] + ([pipe.shadow] if pipe.shadow is not None else [])
    # the pipeline and the call's hub let go of it; a hub that still points at it sees it empty
    held = [getattr(h, "_cache", None) for h in hubs]
    return cache is None and pipe.identity._cache is None and all(c is None or not c._items for c in held)


def test_the_cache_is_cleared_and_detached_at_finish() -> None:
    pipe, _ = _run("log")
    assert _cache_empty(pipe)


def test_the_cache_is_cleared_and_detached_on_rollback() -> None:
    pipe, outs = make("log")
    drive(pipe, call(pipe.bind.recall_bot_id, SCENE, seconds=100, bot_audio=True))
    pipe.update_bind(replace(pipe.bind, identity=None))
    assert _cache_empty(pipe)
    drive(pipe, call(pipe.bind.recall_bot_id, SCENE, seconds=130, from_s=100, bot_audio=True))
    assert _cache_empty(pipe)


# ── M2: the new code can never hurt today's path ─────────────────────────────────────────────────

ENTRY_POINTS = ["on_face_sample", "on_visual", "on_audio_frame", "on_bot_frame", "tick", "finish", "reset_candidate"]


def _bot_corrected_call(pipe: CallPipeline) -> tuple[list[Any], list[Any]]:
    """Lexy's own tile is taken for the candidate first (no bot id in the first bind), then the
    re-bind names it (a bot correction, which resets the hubs), then the real candidate joins.
    Returns the messages before and after the re-bind."""
    bot = pipe.bind.recall_bot_id
    joins = [(0, "join", BOT_PID), (40, "join", 101)]
    parts = [Part(0, 30, pid=BOT_PID, hz=400.0, lips="still"), Part(40, 150), Part(150, 170, faces=0, talk=False), Part(170, 200)]
    msgs = list(call(bot, parts, seconds=30, joins=joins))
    rest = list(call(bot, parts, seconds=200, joins=joins, from_s=30, bot_audio=True))
    return msgs, rest


def _drive_indexed(pipe: CallPipeline, outs: list[Any], msgs: list[Any], tagged: list[tuple[int, Any]], base: int) -> None:
    last = None
    for k, msg in enumerate(msgs):
        n = len(outs)
        pipe.handle(msg, (pipe.media_now or T0) + 300)
        now = pipe.media_now
        if now is not None and (last is None or now - last >= 200):
            pipe.tick(now + 300)
            last = now
        tagged += [(base + k, o) for o in outs[n:]]


def _full(
    mode: str, raising: str | None = None, monkeypatch: pytest.MonkeyPatch | None = None
) -> tuple[CallPipeline, list[Any], list[tuple[int, Any]]]:
    pipe, outs = make(mode, bot_participant_id=None)
    if raising is not None:
        target = pipe.shadow if mode == "log" else pipe.identity
        assert target is not None
        orig = getattr(target, raising)

        def boom(*a: Any, **k: Any) -> Any:
            if target.live:  # a fault of the new code: today's path (live off) still works
                raise RuntimeError("injected")
            return orig(*a, **k)

        setattr(target, raising, boom)
    first_part, rest = _bot_corrected_call(pipe)
    tagged: list[tuple[int, Any]] = []
    _drive_indexed(pipe, outs, first_part, tagged, 0)
    pipe.update_bind(replace(pipe.bind, bot_participant_id=BOT_PID))
    _drive_indexed(pipe, outs, rest, tagged, len(first_part))
    n = len(outs)
    pipe.finish()
    tagged += [(10**9, o) for o in outs[n:]]
    return pipe, outs, tagged


def _today_shape(tagged: list[tuple[int, Any]]) -> list[tuple[int, str]]:
    return [(k, f"{type(o).__name__}:{o!r}") for k, o in tagged]


@pytest.mark.parametrize("entry", ENTRY_POINTS)
def test_log_with_a_failing_shadow_entry_point_publishes_exactly_what_off_publishes(entry: str, monkeypatch: pytest.MonkeyPatch) -> None:
    rec = Recorder()
    monkeypatch.setattr(pipeline_mod, "_presence_log", rec)
    off, _, off_tagged = _full("off")
    log, _, log_tagged = _full("log", entry)
    # same outputs at the same message (a face-missing post is neither skipped nor delayed)
    assert _today_shape(log_tagged) == _today_shape(off_tagged)
    assert any(isinstance(o, PresenceOut) and o.state.face == "absent" for _, o in off_tagged)
    hf_off, hf_log = off.health_fields(), log.health_fields()
    hf_off.pop("busy_ms"), hf_log.pop("busy_ms")
    assert hf_log == hf_off
    if log.identity_errors >= pipeline_mod.LIVE_ERRORS_MAX:
        offs = [x for x in rec.lines if x[2].get("phase") == "identity_off_errors"]
        assert len(offs) == 1, rec.lines
        assert log.shadow is None and log.live_hub is None and log.identity_stats() is None
    else:
        assert entry in ("finish", "reset_candidate") or log.identity_errors == 0, (entry, log.identity_errors)


@pytest.mark.parametrize("entry", ["on_face_sample", "on_audio_frame", "tick"])
def test_on_with_three_failures_rolls_back_to_todays_hub_and_the_call_goes_on(entry: str, monkeypatch: pytest.MonkeyPatch) -> None:
    rec = Recorder()
    monkeypatch.setattr(pipeline_mod, "_presence_log", rec)
    pipe, outs, tagged = _full("on", entry)
    assert pipe.identity_errors >= 3
    assert pipe.identity.live is False and pipe.identity_mode == "off" and pipe.live_hub is None
    assert len([x for x in rec.lines if x[2].get("phase") == "identity_off_errors"]) == 1
    assert any(isinstance(o, PresenceOut) and o.state.face == "absent" for _, o in tagged)
    assert any(isinstance(o, PresenceOut) for k, o in tagged if k > len(tagged) // 2)


# ── M4: a bot correction and a rejoin leave nothing of the previous person ────────────────────────


def test_after_a_bot_correction_the_real_candidate_enrols_and_nothing_stays_open() -> None:
    pipe, outs, _ = _full("on")
    h = pipe.identity
    assert h.live is True
    assert h.voice_status == "done", (h.voice_status, h.enrol_rejected)
    assert h.voice_rule is None or h.voice_rule.open is None
    assert h.face_rule is None or h.face_rule.open is None
    assert all(e is not None for spans in h._ext.values() for _, e in spans)
    assert pipe.live_lips is not None and not pipe.live_lips.open


def test_a_rejoin_with_a_new_participant_id_resets_the_lip_rule_and_closes_every_noted_episode() -> None:
    pipe, outs = make("on")
    joins = [(0, "join", 101), (70, "leave", 101), (74, "join", 102)]
    parts = [Part(0, 50), Part(50, 70, hz=330.0, lips="still"), Part(74, 160, pid=102)]
    drive(pipe, call(pipe.bind.recall_bot_id, parts, seconds=160, joins=joins, bot_audio=True))
    h, lips = pipe.identity, pipe.live_lips
    assert lips is not None and lips.episodes >= 1 and not lips.open and lips.word != "still"
    assert all(e is not None for spans in h._ext.values() for _, e in spans)
    assert h.voice_rule is None or h.voice_rule.open is None
    assert h.voice_status == "done"


# ── M1 and S3: the session ───────────────────────────────────────────────────────────────────────


class Api:
    def __init__(self, hang_first: bool = False) -> None:
        self.bodies: list[dict[str, Any]] = []
        self.release = asyncio.Event()
        self._hang = hang_first

    async def presence(self, body: dict[str, Any]) -> Any:
        from r1_watch.api_client import ApiResponse

        self.bodies.append(dict(body))
        if self._hang:
            self._hang = False
            await self.release.wait()
        return ApiResponse("ok", 200, {"relayed": True})


def session(mode: str, *, block: Any = BLOCK, api: Any = None) -> LiveSession:
    bind = replace(default_bind(booking_id="11111111-2222-4333-8444-555555555555", epoch=3), presence=True, identity=block)
    return LiveSession(
        bind,
        deps=deps_for(mode),
        api=api or Api(),
        allowed_hosts=frozenset({"127.0.0.1"}),
        log=StructuredLogger(stream=io.StringIO()),
        request_close=lambda _c, _r: None,
        wall_ms=lambda: T0 + 100_000,
    )


async def _settle(s: LiveSession) -> None:
    for _ in range(40):
        await asyncio.sleep(0.005)


async def _stop(s: LiveSession) -> None:
    for task in s._tasks:
        task.cancel()
    await asyncio.gather(*s._tasks, return_exceptions=True)


PRESENT = PresenceState("present", 1, "on", "ok")
ABSENT = PresenceState("absent", 0, "on", "ok")
IDENT = IdentityState(face="ok", voice="mismatch", lips="still", tmpl="locked", fe=0, ve=1, le=1, vn=3, ln=2)


def test_an_identity_only_update_never_replaces_or_drops_a_pending_face_missing_post() -> None:
    async def main() -> None:
        api = Api(hang_first=True)
        s = session("on", api=api)
        s._dispatch([PresenceOut(PRESENT, None)])
        await _settle(s)
        assert len(api.bodies) == 1  # in flight, hanging
        s._dispatch([PresenceOut(ABSENT, T0 + 90_000)])
        s._dispatch([PresenceOut(ABSENT, T0 + 90_000, identity=IDENT, identity_only=True)])
        s._dispatch([PresenceOut(ABSENT, T0 + 90_000, identity=replace(IDENT, vn=4), identity_only=True, quiet=True)])
        api.release.set()
        await _settle(s)
        faces = [b["face"] for b in api.bodies]
        assert faces[:2] == ["present", "absent"], faces
        assert api.bodies[1].get("identity", {}).get("vn") == 4
        await _stop(s)

    asyncio.run(main())


def test_an_identity_only_update_in_the_same_batch_keeps_the_absence_first() -> None:
    async def main() -> None:
        api = Api()
        s = session("on", api=api)
        s._dispatch([PresenceOut(ABSENT, T0 + 90_000), PresenceOut(PRESENT, None, identity=IDENT, identity_only=True)])
        await _settle(s)
        assert api.bodies and api.bodies[0]["face"] == "absent" and api.bodies[0]["identity"]["voice"] == "mismatch"
        await _stop(s)

    asyncio.run(main())


@pytest.mark.parametrize("mode,block,expect", [("on", BLOCK, True), ("on", None, False), ("log", BLOCK, False), ("off", BLOCK, False)])
def test_the_identity_object_needs_the_current_blocks_and_mode_on(mode: str, block: Any, expect: bool) -> None:
    async def main() -> None:
        s = session(mode, block=block)
        s._identity_latest = IDENT
        body = s.presence_body(PresenceOut(PRESENT, None, identity=IDENT))
        assert ("identity" in body) is expect
        if expect:
            assert api_identity_error(body["identity"]) is None
            assert len(json.dumps(body["identity"], separators=(",", ":"))) <= 160

    asyncio.run(main())


def _health_keys() -> set[str] | None:
    if not API_WIRE.exists():
        return None
    src = API_WIRE.read_text(encoding="utf-8")
    m = re.search(r"R1_INTEGRITY_HEALTH_COUNTERS = Object\.freeze\(\[(.*?)\]", src, re.S)
    assert m is not None
    counters = set(re.findall(r"'(\w+)'", m.group(1)))
    body = re.search(r"export function r1IntegrityHealthSchema\(\).*?\.strict\(\);", src, re.S)
    assert body is not None
    named = set(re.findall(r"^\s+(\w+)[:,]", body.group(0), re.M))
    return counters | named


def test_health_carries_identity_stats_only_when_live_and_within_the_apis_keys() -> None:
    async def main() -> None:
        keys = _health_keys()
        for mode, block, live in (("on", BLOCK, True), ("log", BLOCK, True), ("on", None, False), ("off", BLOCK, False)):
            s = session(mode, block=block)
            drive(s._pipeline, call(s.bind.recall_bot_id, SCENE, seconds=200, bot_audio=True))
            s._snapshot(final=True)
            body = s.health_body("bound")
            assert ("identity_stats" in body) is live, (mode, block)
            if keys is not None:
                assert set(body) <= keys, set(body) - keys
            if live:
                stats = body["identity_stats"]
                assert api_stats_error(stats) is None, stats
                assert set(stats) <= set(API_STATS_NUMBERS) | set(API_STATS_WORDS) | set(API_STATS_TIMELINES)
                assert len(json.dumps(stats, separators=(", ", ": "))) <= IDENTITY_STATS_MAX_BYTES

    asyncio.run(main())


def test_identity_stats_are_built_on_the_health_cadence_and_once_at_the_end() -> None:
    async def main() -> None:
        s = session("on")
        drive(s._pipeline, call(s.bind.recall_bot_id, SCENE, seconds=60))
        made = {"n": 0}
        real = s._pipeline.identity_stats

        def counted() -> Any:
            made["n"] += 1
            return real()

        s._pipeline.identity_stats = counted  # type: ignore[method-assign]
        for _ in range(200):  # 200 ticks within a fraction of a second
            s._snapshot()
        assert made["n"] == 1
        s._stats_at -= session_mod.IDENTITY_STATS_EVERY_S + 0.1
        s._snapshot()
        assert made["n"] == 2
        s._snapshot(final=True)
        assert made["n"] == 3
        s._health_every = 1.0
        s._stats_at -= 1.1
        s._snapshot()
        assert made["n"] == 4

    asyncio.run(main())


def test_identity_stats_that_raise_are_counted_and_never_stop_the_worker_or_presence() -> None:
    async def main() -> None:
        api = Api()
        s = session("on", api=api)

        def boom() -> Any:
            raise RuntimeError("injected")

        s._pipeline.identity_stats = boom  # type: ignore[method-assign]
        before = s._pipeline.identity_errors
        s._snapshot(final=True)
        assert s._pipeline.identity_errors == before + 1 and s._identity_stats is None
        assert "identity_stats" not in s.health_body("bound")
        s._dispatch([PresenceOut(ABSENT, T0 + 90_000)])
        await _settle(s)
        assert api.bodies and api.bodies[-1]["face"] == "absent"
        await _stop(s)

    asyncio.run(main())


# ── R1-R3 (after the builder's next commits): failed and partial rollbacks ──────────────────────


def _raise_on_stop(pipe: CallPipeline) -> None:
    def boom(*_a: Any, **_k: Any) -> Any:
        raise RuntimeError("injected")

    pipe.identity.stop_live = boom  # type: ignore[method-assign]


def test_r1_a_rollback_that_raises_still_applies_the_rest_of_the_bind() -> None:
    pipe, outs = make("on", bot_participant_id=None)
    drive(pipe, call(pipe.bind.recall_bot_id, SCENE, seconds=60))
    _raise_on_stop(pipe)
    pipe.update_bind(replace(pipe.bind, identity=None, bot_participant_id=BOT_PID))  # must not raise
    assert pipe.tracker.bot_participant_id == BOT_PID


def test_r2_after_a_failed_rollback_todays_rules_run_cleanly() -> None:
    pipe, outs = make("on")
    drive(pipe, call(pipe.bind.recall_bot_id, SCENE, seconds=100, bot_audio=True))
    _raise_on_stop(pipe)
    pipe.update_bind(replace(pipe.bind, identity=None))
    errors = pipe.identity_errors
    invalid = pipe.invalid_messages
    n = len(outs)
    for msg in call(pipe.bind.recall_bot_id, SCENE + [Part(240, 260, faces=0, talk=False)], seconds=270, from_s=100, bot_audio=True):
        pipe.handle(msg, (pipe.media_now or T0) + 300)
        pipe.tick((pipe.media_now or T0) + 300)  # raises here would fail the test
    pipe.finish()
    later = outs[n:]
    assert pipe.identity_errors - errors <= 1 and pipe.invalid_messages == invalid
    assert any(isinstance(o, FlagOut) for o in later)
    assert any(isinstance(o, PresenceOut) and o.state.face == "absent" for o in later)
    assert not [o for o in later if isinstance(o, FlagOut) and o.episode.measured.get("live") == 1]


def _identities_after(outs: list[Any], n: int) -> list[Any]:
    return [i for i in presence_identities(outs[n:]) if i is not None]


def test_r3_after_a_rollback_with_the_block_still_bound_one_final_identity_object_then_none() -> None:
    pipe, outs = make("on")
    drive(pipe, call(pipe.bind.recall_bot_id, SCENE, seconds=160))
    before = [i for i in presence_identities(outs) if i is not None][-1]
    n = len(outs)

    # three failures roll the call back while the bind still carries the block
    hub, orig = pipe.identity, pipe.identity.tick

    def boom(*a: Any, **k: Any) -> Any:
        if hub.live:
            raise RuntimeError("injected")
        return orig(*a, **k)

    pipe.identity.tick = boom  # type: ignore[method-assign]
    drive(pipe, call(pipe.bind.recall_bot_id, SCENE, seconds=240, from_s=160))
    assert pipe.identity.live is False
    finals = _identities_after(outs, n)
    assert len(finals) == 1, finals
    f = finals[0]
    assert (f.face, f.voice, f.lips, f.tmpl) == ("unknown", "unknown", "unknown", "off")
    assert (f.fe, f.ve, f.le) == (before.fe, before.ve, before.le)
    body = f.body()
    assert api_identity_error(body) is None and len(json.dumps(body, separators=(",", ":"))) <= 160


def test_r3_after_a_rollback_by_rebind_without_the_block_no_identity_is_sent() -> None:
    async def main() -> None:
        api = Api()
        s = session("on", api=api)
        drive(s._pipeline, call(s.bind.recall_bot_id, SCENE, seconds=160))
        s._flush_pending()
        await _settle(s)
        s.bind = replace(s.bind, identity=None)
        s._pipeline.update_bind(s.bind)
        s._flush_pending()
        mark = len(api.bodies)
        s._dispatch([PresenceOut(ABSENT, T0 + 170_000)])
        await _settle(s)
        assert api.bodies[mark:] and all("identity" not in b for b in api.bodies[mark:])
        await _stop(s)

    asyncio.run(main())
