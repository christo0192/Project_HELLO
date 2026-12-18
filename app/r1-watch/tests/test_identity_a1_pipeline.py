"""Independent tests of A1 at the pipeline: W-0 isolation, ``log`` beside ``off``, W-I1 and rollback.

Written from design-v2 PACKET A1 ("byte-identical when off", "A1 rollback", tests 10 and 11), not
from the builder's code. Synthetic calls only (fake codec, fake embedders).
"""

from __future__ import annotations

import itertools
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, replace
from typing import Any

import pytest
from fake_recall import audio_message, participant_event, video_message
from test_identity_a1_contracts import api_stats_error

from r1_watch.contracts import IdentityBind, IdentityRule
from r1_watch.engines import AnalysisPool
from r1_watch.pipeline import CallPipeline, FlagOut, PipelineDeps
from r1_watch.postcall import PostCallAnalyser
from r1_watch.presence import PresenceOut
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
BLOCK = IdentityBind(face="log", voice="log", lips="log", rule=IdentityRule())


@dataclass(frozen=True)
class Part:
    start_s: float
    end_s: float
    pid: int = 101
    who: int = 1
    hz: float = 220.0
    lips: str = "moving"  # "moving" | "still"
    talk: bool = True
    faces: int = 1


def call(
    bot: str,
    parts: Sequence[Part],
    *,
    seconds: float,
    joins: Sequence[tuple[float, str, int]] = ((0, "join", 101),),
    from_s: float = 0.0,
    bot_audio: bool = False,
) -> Iterator[dict[str, Any]]:
    """10 frames a second; while ``talk`` the speech runs 6 s on, 2 s off (an answer rhythm).
    ``from_s`` starts the stream later (joins before it are not repeated); ``bot_audio`` adds Lexy's
    channel (a tone in the candidate's pauses)."""
    events = [e for e in sorted(joins) if e[0] >= from_s]
    ei = 0
    for i in range(int(from_s * 10), int(seconds * 10)):
        sec = i / 10
        t = T0 + i * 100
        while ei < len(events) and events[ei][0] <= sec:
            s, kind, pid = events[ei]
            yield participant_event(bot, kind, pid, T0 + int(s * 1000))
            ei += 1
        if bot_audio:
            lexy = sec % 8 >= 6
            yield audio_message(bot, BOT_PID, t, tone_pcm(100, freq=400.0) if lexy else silence_pcm(100))
        p = next((x for x in parts if x.start_s <= sec < x.end_s), None)
        if p is None:
            continue
        talking = p.talk and sec % 8 < 6
        lip = (0.14 if i % 2 else 0.02) if (p.lips == "moving" and talking) else 0.02
        faces = ([face_spec(who=p.who, lip_open=lip)] + [face_spec(cx=0.8, who=50 + k) for k in range(p.faces - 1)]) if p.faces else []
        yield video_message(bot, p.pid, t, fake_video_payload(faces=faces, key=(i % 20 == 0)))
        yield audio_message(bot, p.pid, t, tone_pcm(100, freq=p.hz) if talking else silence_pcm(100))


def pipe_for(
    mode: str = "off", *, block: IdentityBind | None = BLOCK, enrol: str = "on", presence: bool = True
) -> tuple[CallPipeline, list[Any]]:
    bind = replace(default_bind(), presence=presence, identity=block)
    n = itertools.count()
    deps = PipelineDeps(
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
    outs: list[Any] = []
    return CallPipeline(bind, deps, outs.append), outs


def drive(pipe: CallPipeline, msgs: Any) -> None:
    last = None
    for msg in msgs:
        pipe.handle(msg, (pipe.media_now or T0) + 300)
        now = pipe.media_now
        if now is not None and (last is None or now - last >= 200):
            pipe.tick(now + 300)
            last = now


#: the candidate answers 120 s, then someone else speaks 60 s into the same microphone with the
#: candidate's face in view and the lips still (RCA 1.4), then the candidate again
SWAP = [Part(0, 120), Part(120, 180, hz=330.0, lips="still"), Part(180, 240)]


def run(mode: str, parts: Sequence[Part] = SWAP, seconds: float = 240, **kw: Any) -> tuple[CallPipeline, list[Any]]:
    pipe, outs = pipe_for(mode, **kw)
    drive(pipe, call(pipe.bind.recall_bot_id, parts, seconds=seconds))
    pipe.finish()
    return pipe, outs


def shape(outs: list[Any]) -> list[str]:
    """Everything the pipeline emitted, as text (the episode ids are deterministic here)."""
    return [f"{type(o).__name__}:{o!r}" for o in outs]


def presence_identities(outs: list[Any]) -> list[Any]:
    return [o.identity for o in outs if isinstance(o, PresenceOut)]


# ── W-0 and "byte-identical when off" ───────────────────────────────────────────────────────────


def test_off_with_the_block_and_on_without_the_block_are_todays_pipeline() -> None:
    today, today_outs = run("off", block=None)
    off_block, off_outs = run("off")
    on_no_block, on_outs = run("on", block=None)
    assert shape(off_outs) == shape(today_outs)
    assert shape(on_outs) == shape(today_outs)
    for p in (today, off_block, on_no_block):
        assert p.identity_mode == "off" and p.live_hub is None and p.shadow is None and p.live_lips is None
        assert p.identity.live is False and p.identity_stats() is None
    assert all(i is None for i in presence_identities(today_outs))
    assert any(isinstance(o, FlagOut) for o in today_outs)  # the scenario does raise today's flags


def test_log_mode_publishes_exactly_what_off_publishes_and_counts_the_shadow() -> None:
    _, off_outs = run("off")
    log, log_outs = run("log")
    assert shape(log_outs) == shape(off_outs)
    assert all(i is None for i in presence_identities(log_outs))
    assert log.identity.live is False and log.shadow is not None and log.shadow.live is True
    stats = log.identity_stats()
    assert stats is not None and api_stats_error(stats) is None, stats
    assert {"shadow_face_n", "shadow_voice_n", "shadow_lips_n"} <= set(stats)
    # the shadow saw the second voice with the lips still: it counted an episode it never published
    assert stats["shadow_voice_n"] + stats["shadow_lips_n"] >= 1  # type: ignore[operator]
    assert not any(isinstance(o, FlagOut) and o.episode.detection_id == "shadow" for o in log_outs)


def test_log_mode_with_the_switch_and_no_block_is_off() -> None:
    _, off_outs = run("off", block=None)
    log, log_outs = run("log", block=None)
    assert log.shadow is None and shape(log_outs) == shape(off_outs)


# ── W-I1 in ``on`` ───────────────────────────────────────────────────────────────────────────────


def test_on_mode_carries_the_identity_state_on_presence_outs() -> None:
    pipe, outs = run("on")
    ids = [i for i in presence_identities(outs) if i is not None]
    assert ids, "no identity state was ever published"
    assert any(i.tmpl == "locked" for i in ids)
    assert any(i.lips == "still" or i.voice == "mismatch" for i in ids)
    stats = pipe.identity_stats()
    assert stats is not None and api_stats_error(stats) is None, stats
    assert "shadow_face_n" not in stats


def test_on_mode_without_presence_in_the_bind_publishes_no_identity() -> None:
    _, outs = run("on", presence=False)
    assert not any(isinstance(o, PresenceOut) for o in outs)


def test_on_mode_an_open_and_a_close_are_urgent_and_a_counter_only_change_is_quiet() -> None:
    _, outs = run("on")
    seen = [o for o in outs if isinstance(o, PresenceOut) and o.identity_only]
    assert seen
    prev = None
    for o in seen:
        if prev is not None:
            urgent = (o.identity.voice == "mismatch") != (prev.voice == "mismatch") or (o.identity.lips == "still") != (
                prev.lips == "still"
            )
            if urgent:
                assert o.quiet is False, (prev, o.identity)
            elif (o.identity.fe, o.identity.ve, o.identity.le) == (prev.fe, prev.ve, prev.le):
                assert o.quiet is True, (prev, o.identity)
        prev = o.identity


# ── A1 rollback: the API modes go off, the next re-bind drops the block ───────────────────────


def test_a_rebind_without_the_block_returns_the_call_to_todays_hub() -> None:
    """Design A1 rollback: "set the API modes to off: the next 30 s re-bind drops the block. The live
    hub then returns to today's." """
    pipe, outs = pipe_for("on")
    msgs = list(call(pipe.bind.recall_bot_id, [Part(0, 60)], seconds=60))
    drive(pipe, msgs)
    assert pipe.identity.live is True
    pipe.update_bind(replace(pipe.bind, identity=None))
    assert pipe.identity.live is False or pipe.identity_mode == "off"


def test_after_the_rollback_rebind_no_live_episode_is_raised() -> None:
    """After the re-bind that drops the block, a second voice with still lips must be judged as today
    (no live voice or lip flags carrying ``measured.live``)."""
    pipe, outs = pipe_for("on")
    bot = pipe.bind.recall_bot_id
    msgs = list(call(bot, SWAP, seconds=240))
    cut = len(msgs) // 2  # about 100 s in: the template is locked, the second voice comes later
    drive(pipe, msgs[:cut])
    pipe.update_bind(replace(pipe.bind, identity=None))
    start = len(outs)
    drive(pipe, msgs[cut:])
    pipe.finish()
    live_flags = [o for o in outs[start:] if isinstance(o, FlagOut) and o.episode.measured.get("live") == 1]
    assert not live_flags, [(o.episode.rule_id, o.episode.measured) for o in live_flags]


# ── W-L1 across a replaced candidate participant ─────────────────────────────────────────────────


def test_a_lip_episode_does_not_survive_the_candidate_leaving() -> None:
    """The candidate (pid 101) sits still-lipped while a voice speaks (a lip episode opens), then
    leaves; the same person rejoins as pid 102 and speaks normally. The old episode must not stay
    ``still`` (W-L1: no face -> closes with ``unknown``)."""
    pipe, outs = pipe_for("on")
    joins = [(0, "join", 101), (60, "leave", 101), (64, "join", 102)]
    parts = [Part(0, 40), Part(40, 60, hz=330.0, lips="still"), Part(64, 120, pid=102)]
    drive(pipe, call(pipe.bind.recall_bot_id, parts, seconds=120, joins=joins))
    lips = pipe.live_lips
    assert lips is not None and lips.episodes >= 1
    assert not lips.open and lips.word != "still"
    assert pipe.identity.lips_open is False


def test_a_lip_episode_closes_unknown_when_the_candidate_leaves_and_nobody_rejoins() -> None:
    pipe, outs = pipe_for("on")
    joins = [(0, "join", 101), (60, "leave", 101)]
    parts = [Part(0, 40), Part(40, 60, hz=330.0, lips="still")]
    msgs = list(call(pipe.bind.recall_bot_id, parts, seconds=60, joins=joins))
    bot = pipe.bind.recall_bot_id
    # the call goes on: Lexy's own audio keeps the media clock running for 10 s after the leave
    msgs += [audio_message(bot, BOT_PID, T0 + 60_000 + k * 100, silence_pcm(100)) for k in range(100)]
    drive(pipe, msgs)
    assert pipe.live_lips is not None and pipe.live_lips.episodes >= 1
    assert (pipe.media_now or 0) >= T0 + 69_000
    assert not pipe.live_lips.open and pipe.live_lips.word == "unknown"


# ── after-call isolation ─────────────────────────────────────────────────────────────────────────


def test_the_after_call_hub_is_never_live() -> None:
    a = PostCallAnalyser(default_bind().rules, vad=fake_vad(), voice_embedder=FakeVoiceEmbedder(), ids=lambda: "x")
    assert a.identity.live is False
    assert a.identity.face_rule is None or a.identity.face_rule._clear is None


@pytest.mark.parametrize("mode", ["log", "on"])
def test_lexys_voice_in_the_candidates_microphone_with_still_lips_opens_no_lip_episode(mode: str) -> None:
    """Lexy's echo is not the candidate's speech: with the candidate's lips still while only Lexy's
    voice leaks in, the lip rule must not open (W-L1 counts the candidate's voiced time only)."""
    pipe, outs = pipe_for(mode)
    bot = pipe.bind.recall_bot_id
    msgs: list[dict[str, Any]] = [participant_event(bot, "join", 101, T0)]
    for i in range(600):
        t = T0 + i * 100
        msgs.append(video_message(bot, 101, t, fake_video_payload(faces=[face_spec(who=1, lip_open=0.02)], key=(i % 20 == 0))))
        msgs.append(audio_message(bot, 101, t, silence_pcm(100)))
        msgs.append(audio_message(bot, BOT_PID, t, tone_pcm(100, freq=400.0)))
    drive(pipe, msgs)
    assert pipe.live_lips is not None and pipe.live_lips.episodes == 0


# ── follow-up: what the rollback fix promises at the pipeline ───────────────────────────────────


def _rolled_back(mode: str) -> tuple[CallPipeline, list[Any], list[dict[str, Any]], int]:
    """A call in ``mode`` that reaches a lip/voice episode (the second voice), then a re-bind without
    the block while it is open. Returns the pipe, outs, the rest of the messages and outs' length."""
    pipe, outs = pipe_for(mode)
    msgs = list(call(pipe.bind.recall_bot_id, [Part(0, 120), Part(120, 300, hz=330.0, lips="still")], seconds=300))
    cut = len(msgs) * 160 // 300  # about 160 s in: 40 s into the second voice
    drive(pipe, msgs[:cut])
    mark = len(outs)
    pipe.update_bind(replace(pipe.bind, identity=None))
    return pipe, outs, msgs[cut:], mark


def test_rollback_in_on_ends_the_open_live_episode_as_superseded_and_publishes_nothing_live_after() -> None:
    pipe, outs, rest, mark = _rolled_back("on")
    assert any(i is not None and (i.voice == "mismatch" or i.lips == "still") for i in presence_identities(outs[:mark]))
    ended = [o for o in outs[mark:] if isinstance(o, FlagOut) and o.kind == "end" and o.episode.measured.get("ended_by") == "superseded"]
    assert ended, "the open live episode did not end as superseded"
    after = len(outs)
    drive(pipe, rest)
    pipe.finish()
    assert all(i is None for i in presence_identities(outs[after:]))
    assert not [o for o in outs[after:] if isinstance(o, FlagOut) and o.episode.measured.get("live") == 1]
    assert pipe.identity_stats() is None and pipe.live_hub is None and pipe.live_lips is None and pipe.shadow is None
    assert pipe.identity_mode == "off" and pipe.identity.live is False


def test_rollback_in_log_drops_the_shadow_and_its_numbers() -> None:
    pipe, outs, rest, _ = _rolled_back("log")
    assert pipe.shadow is None and pipe.live_hub is None and pipe.identity_stats() is None
    drive(pipe, rest)
    pipe.finish()
    assert all(i is None for i in presence_identities(outs))


@pytest.mark.parametrize("mode", ["log", "on"])
def test_a_later_rebind_with_the_block_does_not_bring_the_live_hub_back(mode: str) -> None:
    pipe, outs, rest, _ = _rolled_back(mode)
    pipe.update_bind(replace(pipe.bind, identity=BLOCK))
    after = len(outs)
    drive(pipe, rest)
    assert pipe.identity_mode == "off" and pipe.identity.live is False
    assert pipe.live_hub is None and pipe.shadow is None and pipe.live_lips is None
    assert all(i is None for i in presence_identities(outs[after:]))


def test_rollback_before_any_media_is_quiet_and_today_runs_from_the_start() -> None:
    pipe, outs = pipe_for("on")
    pipe.update_bind(replace(pipe.bind, identity=None))
    assert pipe.identity_mode == "off" and pipe.identity.live is False
    today, today_outs = pipe_for("off", block=None)
    msgs = list(call(pipe.bind.recall_bot_id, SWAP, seconds=240))
    drive(pipe, msgs)
    drive(today, msgs)
    pipe.finish()
    today.finish()
    # the same flags as today (the hub was built live, so ids and counters may differ: compare kinds)
    assert [(o.kind, o.episode.rule_id) for o in outs if isinstance(o, FlagOut)] == [
        (o.kind, o.episode.rule_id) for o in today_outs if isinstance(o, FlagOut)
    ]
