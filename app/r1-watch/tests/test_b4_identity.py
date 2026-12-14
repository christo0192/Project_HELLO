"""Task B4: the sticky-identity scenarios of the independent review (H1, H2), written first.

Scenarios (also listed in the README, "Identity scenarios"):

1. the candidate rejoins under a new id BEFORE the old id leaves;
2. the candidate rejoins under a new id AFTER the old id left;
3. the bot's own id is unknown at first and known later;
4. the bot alone in the call for 2 minutes;
5. a meeting host (an observer) present all along;
6. a co-guest present long before the candidate drops and rejoins;
7. the candidate's id stays gone and only an earlier guest remains (the fallback);
8. a candidate map row (an older socket) that made the bot the candidate;
9. the bot's own id never known for the whole call (Recall never lists the bot, 2026-12-14): a face
   on the pending pick's own camera proves it is not the bot's faceless tile.

Socket-level scenarios (lost, superseded on the same machine or on another, two sockets for one
booking, shutdown) are in ``tests/test_b4_server.py``.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from typing import Any

from fake_recall import audio_message, participant_event, video_message
from identity_helpers import BOT_PID, T0, Seg, build, drive, flags, identity_call, maps, speaking_at

from r1_watch.contracts import CandidateMapRow, parse_iso_ms
from r1_watch.identity import (
    ESTABLISH_MS,
    FACE_PROOF_MIN_PX,
    FACE_PROOF_RATIO,
    FACE_PROOF_SAMPLES,
    FACE_PROOF_SPAN_MS,
    FACE_PROOF_WINDOW_MS,
    REJOIN_FALLBACK_MS,
    BotCorrection,
    CandidateTracker,
    MapWrite,
    UnclearChange,
    is_proof_face,
)
from r1_watch.observations import Face
from r1_watch.pipeline import MapOut, StillOut
from r1_watch.testing import FakeDecoder, face_spec, fake_video_payload, silence_pcm, tone_pcm


def writes(outputs: list[object]) -> list[tuple[int, str, str]]:
    return [(o.participant_id, o.role, o.decided_by) for o in outputs if isinstance(o, MapWrite)]


def arrive(tr: CandidateTracker, pid: int, t_ms: int, is_host: bool = False) -> list[object]:
    return tr.on_join(pid, is_host, None, t_ms) + tr.on_media(pid, is_host, "video", t_ms)


def established(bot: int | None = 900) -> CandidateTracker:
    tr = CandidateTracker()
    tr.set_bot_participant(bot, 0)
    arrive(tr, 101, 0)
    tr.tick(ESTABLISH_MS)
    assert tr.candidate_id == 101
    return tr


# ── 1. rejoin before the old id leaves (H1) ─────────────────────────────────


def test_s1_a_rejoin_before_the_old_id_leaves_becomes_provisional_when_the_old_id_leaves() -> None:
    tr = established()
    assert writes(arrive(tr, 102, 60_000)) == [(102, "other", "rule")]  # the old id is still here
    assert tr.analysis_targets() == {101}
    out = tr.on_leave(101, 62_000)
    assert writes(out) == [(102, "provisional", "rule")]  # the corrected map row
    assert tr.role_of(102) == "provisional" and tr.analysis_targets() == {102}
    assert tr.others_present() == set()  # its speech no longer counts as another person's
    # the face/voice comparison decides: it is the candidate again
    assert writes(tr.decide_rejoin(102, "face", 75_000)) == [(102, "candidate", "face")]
    assert tr.candidate_id == 102 and tr.analysis_targets() == {102}


def test_s1_pipeline_the_rejoin_is_compared_and_becomes_the_candidate() -> None:
    pipe, outs, bind = build()
    # the same person (who=1, 220 Hz) shows up as 102 at 200 s while 101 still lingers until 203 s
    joins = [(0, "join", 101), (200, "join", 102), (203, "leave", 101)]
    segs = [Seg(0, 200, 1, 220), Seg(200, 300, 1, 220, pid=102)]
    drive(pipe, identity_call(bind.recall_bot_id, segs, seconds=300, joins=joins))
    rows = [(m.participant_id, m.role, m.decided_by) for m in maps(outs)]
    assert rows[:3] == [(101, "candidate", "rule"), (102, "other", "rule"), (102, "provisional", "rule")]
    assert rows[-1] == (102, "candidate", "face") or rows[-1] == (102, "candidate", "voice")
    assert pipe.tracker.candidate_id == 102
    assert not flags(outs, "identity_after_rejoin")
    # the candidate's own speech as "102 = other" (200..203 s) may have opened another-voice
    # episode; if it did, it was ended as "reclassified", never left open
    other = flags(outs, "other_participant_speech")
    assert all(f.kind != "start" or any(e.kind == "end" and e.episode.detection_id == f.episode.detection_id for e in other) for f in other)
    assert all(f.episode.measured.get("ended_by") == "reclassified" for f in other if f.kind == "end")
    # analysis continued on 102 after the decision: face samples of 102 were taken
    assert pipe._people[102].samples and pipe._people[102].samples[-1].t_ms > T0 + 290_000


# ── 2. rejoin after the old id left (unchanged behaviour) ──────────────────


def test_s2_a_rejoin_after_the_old_id_left_is_provisional_at_once() -> None:
    tr = established()
    tr.on_leave(101, 30_000)
    assert writes(arrive(tr, 205, 35_000)) == [(205, "provisional", "rule")]
    assert tr.analysis_targets() == {205}


# ── 3. and 4. the bot's own id (H2) ──────────────────────────────────────────


def test_s3_nobody_is_established_while_the_bot_id_is_unknown() -> None:
    tr = CandidateTracker()
    tr.set_bot_participant(None, 0)
    arrive(tr, BOT_PID, 0)  # the bot joins first; Recall does not mark it as a bot
    out = []
    for t in range(0, 120_001, 1_000):
        out += tr.tick(t)
    assert tr.candidate_id is None and writes(out) == []
    assert not [o for o in out if isinstance(o, UnclearChange)]  # the bot is not a second guest
    arrive(tr, 101, 121_000)
    for t in range(121_000, 140_001, 1_000):
        out += tr.tick(t)
    assert tr.candidate_id is None and not [o for o in out if isinstance(o, UnclearChange)]
    # the re-bind carries the bot's id: its join is forgotten, the candidate is established
    out = tr.set_bot_participant(BOT_PID, 141_000)
    assert writes(out) == [] and tr.present() == {101}
    for t in range(141_000, 152_001, 1_000):
        out += tr.tick(t)
    assert writes(out) == [(101, "candidate", "rule")]
    assert tr.role_of(BOT_PID) is None


def test_s3_pipeline_a_null_bot_id_then_a_rebind_never_writes_the_bot_as_candidate() -> None:
    bind = replace(build()[2], bot_participant_id=None)
    pipe, outs, bind = build(bind)
    msgs = list(
        identity_call(
            bind.recall_bot_id,
            [Seg(130, 260, 1, 220)],
            seconds=260,
            joins=[(0, "join", BOT_PID), (125, "join", 101)],
            bot_speaks=[(10, 30), (140, 150)],
        )
    )
    cut = next(i for i, m in enumerate(msgs) if parse_iso_ms(m["data"]["data"]["timestamp"]["absolute"]) >= T0 + 140_000)
    drive(pipe, msgs[:cut], finish=False)
    assert pipe.tracker.candidate_id is None and not maps(outs)
    pipe.update_bind(replace(bind, bot_participant_id=BOT_PID))
    drive(pipe, msgs[cut:])
    rows = [(m.participant_id, m.role) for m in maps(outs)]
    assert rows[0] == (101, "candidate") and (BOT_PID, "candidate") not in rows
    assert not flags(outs, "candidate_unclear")


def test_s4_the_bot_alone_for_two_minutes_with_a_known_id_is_nobody() -> None:
    tr = CandidateTracker()
    tr.set_bot_participant(BOT_PID, 0)
    out = arrive(tr, BOT_PID, 0)
    for t in range(0, 120_001, 1_000):
        out += tr.tick(t)
    assert out == [] and tr.present() == set() and tr.ambiguous_ms == 0


def test_s4_a_participant_with_no_media_of_its_own_is_not_established() -> None:
    tr = CandidateTracker()
    tr.set_bot_participant(BOT_PID, 0)
    tr.on_join(101, False, None, 0)  # joined, but no video and no audio yet
    for t in range(0, 30_001, 1_000):
        assert writes(tr.tick(t)) == []
    tr.on_media(101, False, "audio", 31_000)
    assert writes(tr.tick(31_000 + 1)) == [(101, "candidate", "rule")]


# ── 5. a host observer ───────────────────────────────────────────────────────


def test_s5_a_host_observer_is_never_provisional_and_the_rejoin_still_works() -> None:
    tr = CandidateTracker()
    tr.set_bot_participant(BOT_PID, 0)
    arrive(tr, 50, 0, is_host=True)
    arrive(tr, 101, 1_000)
    tr.tick(1_000 + ESTABLISH_MS)
    assert tr.candidate_id == 101 and tr.role_of(50) == "host"
    arrive(tr, 102, 60_000)
    out = tr.on_leave(101, 61_000)
    assert writes(out) == [(102, "provisional", "rule")]
    out = tr.tick(61_000 + REJOIN_FALLBACK_MS + 1)
    assert writes(out) == [] and tr.role_of(50) == "host"


# ── 6. a co-guest present long before ─────────────────────────────────────────


def test_s6_a_long_present_co_guest_is_not_reclassified_when_the_rejoin_is_provisional() -> None:
    tr = established()
    arrive(tr, 102, 20_000)  # a second guest, present for minutes
    tr.on_leave(101, 400_000)
    assert tr.role_of(102) == "other"  # joined long before the leave: not a rejoin
    assert writes(arrive(tr, 103, 405_000)) == [(103, "provisional", "rule")]
    assert writes(tr.tick(400_000 + REJOIN_FALLBACK_MS + 1)) == []
    assert tr.role_of(102) == "other"


# ── 7. the fallback ──────────────────────────────────────────────────────────


def test_s7_when_the_candidate_stays_gone_the_remaining_guest_is_compared() -> None:
    tr = established()
    arrive(tr, 102, 20_000)
    tr.on_leave(101, 400_000)
    assert writes(tr.tick(400_000 + REJOIN_FALLBACK_MS - 1)) == []
    assert writes(tr.tick(400_000 + REJOIN_FALLBACK_MS)) == [(102, "provisional", "rule")]
    assert tr.analysis_targets() == {102}
    # only once
    assert writes(tr.tick(400_000 + 2 * REJOIN_FALLBACK_MS)) == []


# ── 8. an old map row that made the bot the candidate ─────────────────────────


def test_s8_a_map_that_made_the_bot_the_candidate_is_corrected() -> None:
    tr = CandidateTracker()
    tr.load_map([CandidateMapRow(BOT_PID, "candidate", "rule", 1_000), CandidateMapRow(101, "other", "rule", 2_000)])
    assert tr.candidate_id == BOT_PID
    out = tr.set_bot_participant(BOT_PID, 5_000)
    assert writes(out) == [(BOT_PID, "other", "rule")]
    assert [o for o in out if isinstance(o, BotCorrection)] == [BotCorrection(BOT_PID, 5_000)]
    assert tr.candidate_id is None and tr.role_of(101) is None
    tr.on_media(101, False, "video", 6_000)
    tr.tick(6_000)
    assert writes(tr.tick(6_000 + ESTABLISH_MS)) == [(101, "candidate", "rule")]


def test_s8_pipeline_restarts_enrolment_after_the_bot_was_taken_back() -> None:
    pipe, outs, bind = build()
    bind = replace(bind, bot_participant_id=None, candidate_map=(CandidateMapRow(BOT_PID, "candidate", "rule", T0 - 1_000),))
    pipe, outs, bind = build(bind)
    assert pipe.tracker.candidate_id == BOT_PID and pipe.identity.candidate_id == BOT_PID
    msgs = list(identity_call(bind.recall_bot_id, [Seg(0, 120, 1, 220)], seconds=120, joins=[(0, "join", 101)]))
    drive(pipe, msgs[:50], finish=False)
    pipe.update_bind(replace(bind, bot_participant_id=BOT_PID))
    assert pipe.identity.candidate_id is None and not pipe.identity.has_templates()
    drive(pipe, msgs[50:])
    rows = [(m.participant_id, m.role) for m in maps(outs)]
    assert (BOT_PID, "other") in rows and (101, "candidate") in rows
    assert rows.index((BOT_PID, "other")) < rows.index((101, "candidate"))


# ── 3b. the bot's tile is never watched while its id is unknown (H2) ─────────


def _bot_tile_call(bot: str, seconds: int) -> list[dict]:
    """The bot alone, its tile (Lexy, no face) on video and its voice on audio, from 0 s."""
    from fake_recall import audio_message, participant_event, video_message

    from r1_watch.testing import fake_video_payload, silence_pcm, tone_pcm

    msgs = [participant_event(bot, "join", BOT_PID, T0)]
    for i in range(seconds * 10):
        t = T0 + i * 100
        msgs.append(video_message(bot, BOT_PID, t, fake_video_payload(faces=[], key=(i % 20 == 0))))
        msgs.append(audio_message(bot, BOT_PID, t, tone_pcm(100, freq=400) if (i // 50) % 2 else silence_pcm(100)))
    return msgs


def test_s3b_the_bot_tile_raises_nothing_while_its_id_is_unknown() -> None:
    bind = replace(build()[2], bot_participant_id=None)
    pipe, outs, bind = build(bind)
    assert pipe.tracker.analysis_targets() == set()
    drive(pipe, _bot_tile_call(bind.recall_bot_id, 90), finish=False)
    # 90 s of a faceless tile: no face_absent (or any other) episode, no map row, nobody watched
    assert flags(outs) == [] and maps(outs) == []
    assert pipe.tracker.analysis_targets() == set() and pipe.frames_analysed == 0
    # the tile is the only pick, so it is probed for a face (decoded) but never analysed (MUST 3)
    assert pipe.frames_decoded > 0 and not [o for o in outs if isinstance(o, StillOut)]
    health = pipe.health_fields()
    assert "first_live_frame_abs_ms" not in health and health["cam_src_height_max"] == 0
    pipe.update_bind(replace(bind, bot_participant_id=BOT_PID))
    assert BOT_PID not in pipe._people  # noqa: SLF001 - its decoder and feeder are gone
    pipe.finish()
    assert flags(outs) == [] and maps(outs) == []


# ── 9. the bot's id never known: a face on the pick's own camera (2026-12-14) ─


#: an id that sent audio for the whole real call without ever joining (very likely the bot's own
#: audio, unverified): it must stay nobody, before and after a candidate is established
UNLISTED = 2147483647


def face(who: int = 1, **kw: Any) -> Callable[[float], list[dict[str, Any]]]:
    return lambda sec: [face_spec(who=who, **kw)]


def faceless(sec: float) -> list[dict[str, Any]]:
    return []


def cam_call(
    bot: str,
    seconds: float,
    cams: Mapping[int, Callable[[float], list[dict[str, Any]] | None]],
    *,
    joins: Sequence[tuple[float, str, int, bool]] = (),
    voices: Sequence[int] = (),
    fps: int = 10,
) -> list[dict[str, Any]]:
    """A call where each ``cams`` id sends webcam frames (faces per second of the call, None = no
    frame) and each ``voices`` id sends audio. ``joins``: (second, join|leave, id, is_host)."""
    events = sorted(joins)
    hosts = {pid for _s, _k, pid, host in events if host}
    step = 1000 // fps
    out: list[dict[str, Any]] = []
    ei = 0
    for i in range(int(seconds * fps)):
        sec = i / fps
        t = T0 + i * step
        while ei < len(events) and events[ei][0] <= sec:
            s, kind, pid, host = events[ei]
            out.append(participant_event(bot, kind, pid, T0 + int(s * 1000), is_host=host))
            ei += 1
        for pid, faces_at in cams.items():
            faces = faces_at(sec)
            if faces is not None:
                payload = fake_video_payload(faces=faces, key=(i % (fps * 2) == 0))
                out.append(video_message(bot, pid, t, payload, is_host=pid in hosts))
        for pid in voices:
            freq = 400.0 if pid == UNLISTED else 220.0
            pcm = tone_pcm(step, freq=freq) if speaking_at(sec) else silence_pcm(step)
            out.append(audio_message(bot, pid, t, pcm, is_host=pid in hosts))
    return out


def drive_null_rebinds(pipe: Any, msgs: Sequence[dict[str, Any]], bind: Any, *, check: Callable[[], None] | None = None) -> None:
    """``drive`` with a re-bind every 30 s of media that keeps answering ``bot_participant_id: null``
    (as on the real call), and an optional check after every message."""
    last = None
    next_rebind = T0 + 30_000
    for msg in msgs:
        pipe.handle(msg, (pipe.media_now or T0) + 300)
        now = pipe.media_now
        if now is not None and (last is None or now - last >= 200):
            pipe.tick(now + 300)
            last = now
        if now is not None and now >= next_rebind:
            pipe.update_bind(replace(bind, bot_participant_id=None))
            next_rebind += 30_000
        if check is not None:
            check()


def null_bind(**over: Any) -> Any:
    return replace(build()[2], bot_participant_id=None, **over)


def probe(tr: CandidateTracker, pid: int, start_ms: int, end_ms: int, *, step_ms: int = 500, face_at: Any = None) -> list[object]:
    out: list[object] = []
    for t in range(start_ms, end_ms + 1, step_ms):
        out += tr.on_probe_sample(pid, t, True if face_at is None else face_at(t))
    return out


def test_s9_the_proof_numbers_are_the_binding_ones() -> None:
    from r1_watch.continuity import ID_MIN_FACE_PX

    assert (FACE_PROOF_SAMPLES, FACE_PROOF_SPAN_MS, FACE_PROOF_RATIO, FACE_PROOF_WINDOW_MS) == (6, 3_000, 0.6, 15_000)
    # below the recognition floor on purpose: Meet may send a source only about 200 px tall
    assert FACE_PROOF_MIN_PX == 40.0 < ID_MIN_FACE_PX


def test_s9_production_sequence_a_null_bind_all_call_and_one_human_with_a_face_is_established() -> None:
    """The real call of 2026-12-14: Recall never lists the bot, the bind answers null for the whole
    call, one human joins with a camera showing a face, and an unlisted id sends audio throughout."""
    pipe, outs, bind = build(null_bind())
    msgs = cam_call(bind.recall_bot_id, 120, {101: face()}, joins=[(0, "join", 101, False)], voices=(101, UNLISTED))
    drive_null_rebinds(pipe, msgs, bind)
    assert pipe.tracker.bot_participant_id is None  # the re-binds kept answering null
    assert [(m.participant_id, m.role, m.decided_by) for m in maps(outs)] == [(101, "candidate", "rule")]
    est = pipe.tracker.established_at_ms
    assert est is not None and T0 + ESTABLISH_MS <= est <= T0 + ESTABLISH_MS + 1_000
    assert pipe.frames_decoded > 0 and pipe.frames_analysed > 0
    assert pipe.tracker.analysis_targets() == {101}
    health = pipe.health_fields()
    assert health["frames_analysed"] > 0 and health["cam_src_height_max"] == 720 and "first_live_frame_abs_ms" in health
    # nothing was raised before the candidate existed, and nothing for anyone else
    assert all(f.episode.started_ms >= est and f.episode.participant_id in (101, None) for f in flags(outs))
    pipe.finish()


def test_s9_audio_from_an_id_that_never_joined_stays_nobody_before_and_after_establishment() -> None:
    pipe, outs, bind = build(null_bind())
    msgs = cam_call(bind.recall_bot_id, 90, {101: face()}, joins=[(0, "join", 101, False)], voices=(101, UNLISTED))
    phases: set[bool] = set()

    def check() -> None:
        tr = pipe.tracker
        assert UNLISTED not in tr.present() and tr.role_of(UNLISTED) is None and UNLISTED not in tr.analysis_targets()
        phases.add(tr.candidate_id is not None)

    drive_null_rebinds(pipe, msgs, bind, check=check)
    pipe.finish()
    assert phases == {False, True}  # checked before and after the candidate was established
    assert all(m.participant_id != UNLISTED for m in maps(outs))
    assert all(f.episode.participant_id != UNLISTED for f in flags(outs))
    assert pipe.identity_summary()["unlisted_audio"] == 1


def test_s9_a_faceless_tile_alone_for_two_minutes_is_probed_and_never_established() -> None:
    pipe, outs, bind = build(null_bind())
    drive_null_rebinds(pipe, _bot_tile_call(bind.recall_bot_id, 120), bind)
    assert pipe.tracker.candidate_id is None and maps(outs) == [] and flags(outs) == []
    assert pipe.tracker.analysis_targets() == set() and pipe.tracker.probe_target() == BOT_PID
    # the probe keeps the 2-a-second sampling cadence (no face crops, no per-frame sampling)
    assert 200 <= pipe.probe_samples <= 120 * 2 + 1 and pipe.probe_faces == 0 and pipe.frames_analysed == 0
    pipe.finish()
    assert flags(outs) == [] and maps(outs) == []


def test_s9_too_few_proof_samples_do_not_establish() -> None:
    tr = CandidateTracker()
    arrive(tr, 101, 0)
    # five faces over 4 s (ratio 1, span 4 s): one short of the count
    out = probe(tr, 101, 10_000, 14_000, step_ms=1_000)
    out += tr.tick(14_000)
    assert writes(out) == [] and tr.candidate_id is None
    # the sixth face proves it
    assert writes(tr.on_probe_sample(101, 15_000, True)) == [(101, "candidate", "rule")]


def test_s9_enough_proof_samples_inside_less_than_the_span_do_not_establish() -> None:
    tr = CandidateTracker()
    arrive(tr, 101, 0)
    out = probe(tr, 101, 10_000, 12_500)  # six faces spanning 2.5 s
    out += tr.tick(12_500)
    assert writes(out) == [] and tr.candidate_id is None
    assert writes(tr.on_probe_sample(101, 13_000, True)) == [(101, "candidate", "rule")]  # 3 s span


def test_s9_a_proof_does_not_restart_or_skip_the_10_s_wait() -> None:
    tr = CandidateTracker()
    arrive(tr, 101, 0)
    out = probe(tr, 101, 0, 9_500)  # proved after 3 s, but the pick is only 9.5 s old
    assert writes(out) == []
    assert writes(tr.tick(ESTABLISH_MS)) == [(101, "candidate", "rule")]
    assert tr.established_at_ms == ESTABLISH_MS


def test_s9_sporadic_faces_never_prove_the_ratio() -> None:
    tr = CandidateTracker()
    arrive(tr, BOT_PID, 0)
    out = probe(tr, BOT_PID, 0, 120_000, face_at=lambda t: (t // 500) % 4 == 0)
    assert writes(out) == [] and tr.candidate_id is None
    # the same in the pipeline: a tile that shows a "face" on one sample in four, for 120 s
    pipe, outs, bind = build(null_bind())
    sporadic = lambda sec: [face_spec()] if int(sec * 2) % 4 == 0 else []  # noqa: E731
    msgs = cam_call(bind.recall_bot_id, 120, {BOT_PID: sporadic}, joins=[(0, "join", BOT_PID, False)])
    drive_null_rebinds(pipe, msgs, bind)
    assert maps(outs) == [] and flags(outs) == [] and pipe.tracker.candidate_id is None
    assert pipe.probe_faces > 0 and pipe.probe_faces * 3 < pipe.probe_samples


def test_s9_landmark_only_and_small_faces_never_prove() -> None:
    base = face_spec()
    no_kps = {k: v for k, v in base.items() if k != "kps"}
    assert is_proof_face(Face(0.5, 0.5, 0.2, 0.3, 0.95, 250.0, kps=(0.0,) * 10))
    assert not is_proof_face(Face(0.5, 0.5, 0.2, 0.3, None, 250.0, kps=(0.0,) * 10))  # landmarker only
    assert not is_proof_face(Face(0.5, 0.5, 0.2, 0.3, 0.95, 250.0, kps=None))
    assert not is_proof_face(Face(0.5, 0.5, 0.2, 0.3, 0.95, FACE_PROOF_MIN_PX - 1, kps=(0.0,) * 10))
    assert not is_proof_face(Face(0.5, 0.5, 0.2, 0.3, 0.49, 250.0, kps=(0.0,) * 10))
    for spec in ({**base, "conf": None}, no_kps, {**base, "height_px": FACE_PROOF_MIN_PX - 1}):
        pipe, outs, bind = build(null_bind())
        msgs = cam_call(bind.recall_bot_id, 40, {101: lambda sec, s=spec: [s]}, joins=[(0, "join", 101, False)])
        drive_null_rebinds(pipe, msgs, bind)
        assert pipe.tracker.candidate_id is None and maps(outs) == [] and flags(outs) == [], spec
        assert pipe.probe_samples > 50 and pipe.probe_faces == 0


def test_s9_two_guests_from_the_start_with_the_bot_id_unknown_are_not_probed() -> None:
    tr = CandidateTracker()
    arrive(tr, BOT_PID, 0)
    arrive(tr, 101, 0)
    assert tr.probe_target() is None
    assert tr.on_probe_sample(101, 1_000, True) == [] and tr.on_probe_sample(BOT_PID, 1_000, True) == []
    pipe, outs, bind = build(null_bind())
    joins = [(0, "join", BOT_PID, False), (0, "join", 101, False)]
    msgs = cam_call(bind.recall_bot_id, 60, {BOT_PID: faceless, 101: face()}, joins=joins, voices=(101,))
    drive_null_rebinds(pipe, msgs, bind)
    # the documented gap: no pick, no probe, nobody watched, nothing raised
    assert pipe.tracker.probe_target() is None and pipe.tracker.candidate_id is None
    assert pipe.frames_decoded == 0 and pipe.probe_samples == 0 and maps(outs) == [] and flags(outs) == []


def test_s9_a_human_host_and_a_listed_unmarked_bot_the_bot_is_probed_and_never_established() -> None:
    pipe, outs, bind = build(null_bind())
    joins = [(0, "join", BOT_PID, False), (1, "join", 50, True)]
    msgs = cam_call(bind.recall_bot_id, 120, {BOT_PID: faceless, 50: face(who=2)}, joins=joins, voices=(50,))
    drive_null_rebinds(pipe, msgs, bind)
    tr = pipe.tracker
    assert tr.probe_target() == BOT_PID and tr.candidate_id is None and tr.analysis_targets() == set()
    assert maps(outs) == [] and flags(outs) == []
    assert pipe.probe_samples >= 200 and pipe.probe_faces == 0 and pipe.frames_analysed == 0
    assert pipe.frames_not_watched > 1_000  # the host's camera is never decoded


def test_s9_a_host_alone_with_a_face_is_never_probed_and_the_guest_who_joins_is_established() -> None:
    # a meeting host (HR opening the room) is never the candidate, however long they are alone
    tr = CandidateTracker()
    tr.set_bot_participant(None, 0)
    arrive(tr, 50, 0, is_host=True)
    out = tr.tick(0)
    assert tr.probe_target() is None
    out += probe(tr, 50, 0, 30_000)  # even a caller that reports samples for the host is ignored
    for t in range(0, 30_001, 1_000):
        out += tr.tick(t)
    assert tr.candidate_id is None and writes(out) == []

    pipe, outs, bind = build(null_bind())
    joins = [(0, "join", 50, True), (20, "join", 101, False)]
    guest = face(who=1)
    cams = {50: face(who=2), 101: lambda sec: guest(sec) if sec >= 20 else None}
    msgs = cam_call(bind.recall_bot_id, 60, cams, joins=joins, voices=(50,))
    cut = next(i for i, m in enumerate(msgs) if parse_iso_ms(m["data"]["data"]["timestamp"]["absolute"]) >= T0 + 19_000)
    drive(pipe, msgs[:cut], finish=False)
    assert pipe.tracker.candidate_id is None and pipe.tracker.probe_target() is None
    assert pipe.probe_samples == 0 and pipe.frames_decoded == 0 and maps(outs) == []
    drive(pipe, msgs[cut:])
    rows = [(m.participant_id, m.role) for m in maps(outs)]
    assert (101, "candidate") in rows and (50, "candidate") not in rows
    assert pipe.tracker.candidate_id == 101 and pipe.tracker.role_of(50) == "host"
    # the host observer speaking may be flagged as another voice; the candidate never is
    assert all(f.episode.participant_id == 50 for f in flags(outs, "other_participant_speech"))


def test_s9_a_probe_sample_behind_the_media_clock_never_takes_the_rule_back_in_time() -> None:
    tr = CandidateTracker()
    tr.set_bot_participant(None, 0)
    arrive(tr, 101, 0)
    tr.tick(0)
    probe(tr, 101, 8_000, 10_000)  # 5 proof faces: one short of the proof
    assert tr.tick(12_000) == [] and tr.candidate_id is None
    out = tr.on_probe_sample(101, 11_000, True)  # the frame's time is behind the tick already made
    assert [(o.participant_id, o.role, o.at_ms) for o in out if isinstance(o, MapWrite)] == [(101, "candidate", 12_000)]


class CountingDecoder(FakeDecoder):
    def __init__(self) -> None:
        super().__init__()
        self.decodes = 0
        self.resyncs = 0

    def decode(self, data: bytes, t_ms: int) -> list[Any]:
        self.decodes += 1
        return super().decode(data, t_ms)

    def resync(self) -> None:
        self.resyncs += 1
        super().resync()


def test_s9_the_probe_stops_when_a_second_guest_joins() -> None:
    pipe, outs, bind = build(null_bind())
    pipe.deps.decoder_factory = CountingDecoder
    joins = [(0, "join", 101, False), (5, "join", 102, False)]
    cams = {101: face(), 102: lambda sec: [face_spec(who=2)] if sec >= 5 else None}
    msgs = cam_call(bind.recall_bot_id, 40, cams, joins=joins)
    cut = next(i for i, m in enumerate(msgs) if m["event"] == "participant_events.join" and m["data"]["data"]["participant"]["id"] == 102)
    drive_null_rebinds(pipe, msgs[: cut + 1], bind)
    stream = pipe._people[101].streams["webcam"]  # noqa: SLF001
    decoder = stream.decoder
    assert isinstance(decoder, CountingDecoder) and decoder.decodes > 0 and pipe.probe_samples > 0
    decodes, resyncs, not_watched, probes = decoder.decodes, decoder.resyncs, pipe.frames_not_watched, pipe.probe_samples
    drive_null_rebinds(pipe, msgs[cut + 1 :], bind)
    assert pipe.tracker.probe_target() is None and pipe.tracker.candidate_id is None
    assert decoder.decodes == decodes and decoder.resyncs == resyncs + 1 and stream.paused
    assert pipe.frames_not_watched > not_watched and pipe.probe_samples == probes
    assert maps(outs) == [] and flags(outs) == []


def test_s9_a_probed_id_that_leaves_and_rejoins_needs_a_fresh_wait_and_proof() -> None:
    tr = CandidateTracker()
    arrive(tr, 101, 0)
    assert tr.probe_target() == 101
    assert writes(probe(tr, 101, 0, 4_500)) == []  # proved, but not yet 10 s
    tr.on_leave(101, 5_000)
    assert tr.probe_target() is None and tr.on_probe_sample(101, 5_500, True) == []
    arrive(tr, 101, 6_000)  # the same id is back
    assert writes(tr.tick(16_000)) == [] and tr.candidate_id is None  # its earlier faces are gone
    assert writes(probe(tr, 101, 16_500, 19_000)) == []  # six new faces, 2.5 s span: not yet
    assert writes(tr.on_probe_sample(101, 19_500, True)) == [(101, "candidate", "rule")]


def test_s9_a_rejoin_must_wait_10_s_from_the_rejoin_not_from_the_first_join() -> None:
    tr = CandidateTracker()
    arrive(tr, 101, 0)
    tr.on_leave(101, 5_000)
    arrive(tr, 101, 6_000)
    assert writes(probe(tr, 101, 6_000, 15_500)) == []  # proved, only 9.5 s since the rejoin
    assert writes(tr.tick(16_000)) == [(101, "candidate", "rule")]


def _established_by_face(seconds: float, rebind_at_s: float, bot: int) -> tuple[Any, list[Any]]:
    pipe, outs, bind = build(null_bind())
    msgs = cam_call(bind.recall_bot_id, seconds, {101: face()}, joins=[(0, "join", 101, False)], voices=(101,))
    cut = next(i for i, m in enumerate(msgs) if parse_iso_ms(m["data"]["data"]["timestamp"]["absolute"]) >= T0 + int(rebind_at_s * 1000))
    drive(pipe, msgs[:cut], finish=False)
    assert pipe.tracker.candidate_id == 101 and pipe.identity.candidate_id == 101
    pipe.update_bind(replace(bind, bot_participant_id=bot))
    return pipe, outs


def test_s9_after_a_face_proved_establishment_a_bind_naming_another_id_changes_nothing() -> None:
    pipe, outs = _established_by_face(30, 20, BOT_PID)  # the bot (900) never appeared in the call
    assert pipe.tracker.candidate_id == 101 and pipe.identity.candidate_id == 101 and 101 in pipe._people  # noqa: SLF001
    assert [(m.participant_id, m.role) for m in maps(outs)] == [(101, "candidate")]
    assert pipe.tracker.analysis_targets() == {101}


def test_s9_after_a_face_proved_establishment_a_bind_naming_the_same_id_takes_it_back() -> None:
    pipe, outs = _established_by_face(30, 20, 101)  # the "human" was the bot after all
    assert pipe.tracker.candidate_id is None and pipe.identity.candidate_id is None
    assert 101 not in pipe._people  # noqa: SLF001 - dropped with its decoder and feeder
    assert [(m.participant_id, m.role) for m in maps(outs)] == [(101, "candidate"), (101, "other")]
    assert pipe.tracker.analysis_targets() == set() and pipe.tracker.is_bot(101)


class Spy:
    """Stands in for the capture, the evaluation capture and the frame tap: records media times."""

    def __init__(self) -> None:
        self.writes: list[int] = []
        self.frames: list[int] = []
        self.taps: list[int] = []

    # the capture (``CallCapture``)
    def write(self, pid: int, kind: str, t_ms: int, data: bytes) -> None:
        self.writes.append(t_ms)

    def mark(self, t_ms: int) -> None: ...
    def role(self, pid: int, role: str, at_ms: int) -> None: ...
    def energy(self, key: str, t_ms: int, pcm: bytes) -> None: ...
    def gap(self, pid: int, kind: str) -> None: ...
    def close(self) -> None: ...

    # the evaluation capture
    def frame(self, pid: int, frame: Any) -> None:
        self.frames.append(frame.t_ms)

    def event(self, *args: Any) -> None: ...
    def audio(self, *args: Any) -> None: ...

    # the frame tap
    def __call__(self, pid: int, frame: Any, excluded: Any) -> None:
        self.taps.append(frame.t_ms)


def test_s9_nothing_from_the_probe_period_is_replayed_or_counted() -> None:
    spy = Spy()
    pipe, outs, bind = build(null_bind(), capture=spy)
    pipe.deps.eval_capture = spy
    pipe.deps.frame_tap = spy
    at_establishment: dict[str, Any] = {}

    def sink(out: Any) -> None:
        if isinstance(out, MapOut) and out.write.role == "candidate":
            person = pipe._people[101]  # noqa: SLF001
            at_establishment.update(
                samples=len(person.samples),
                baseline=person.baseline,
                ring=len(person.ring),
                stills=pipe.deps.still_encoder.calls,
                analysed=pipe.frames_analysed,
                probes=pipe.probe_samples,
            )
        outs.append(out)

    pipe._sink = sink  # noqa: SLF001
    msgs = cam_call(bind.recall_bot_id, 60, {101: face()}, joins=[(0, "join", 101, False)], voices=(101,))
    drive_null_rebinds(pipe, msgs, bind)
    est = pipe.tracker.established_at_ms
    assert est is not None
    assert at_establishment == {"samples": 0, "baseline": None, "ring": 0, "stills": 0, "analysed": 0, "probes": at_establishment["probes"]}
    assert at_establishment["probes"] >= FACE_PROOF_SAMPLES
    # the capture, the evaluation capture and the frame tap saw nothing before the establishment
    assert spy.writes and spy.frames and spy.taps
    assert min(spy.writes) >= est and min(spy.frames) >= est and min(spy.taps) >= est
    # frames_analysed counts only samples taken after the establishment
    samples = list(pipe._people[101].samples)  # noqa: SLF001
    assert pipe.frames_analysed == len(samples) and min(s.t_ms for s in samples) >= est
    assert len(pipe._people[101].ring) > 0  # noqa: SLF001 - the ring fills from then on
    pipe.finish()


def test_s9_a_probed_human_who_looks_away_or_leaves_frame_before_establishment_raises_nothing() -> None:
    pipe, outs, bind = build(null_bind())

    def cam(sec: float) -> list[dict[str, Any]] | None:
        if sec >= 9.5:
            return None  # gone from the call
        if sec < 4:
            return [face_spec(yaw=0.0)]
        if sec < 7:
            return [face_spec(yaw=70.0, eye_h=0.6)]  # looks far away while speaking
        return []  # leaves the frame

    joins = [(0, "join", 101, False), (9.5, "leave", 101, False)]
    msgs = cam_call(bind.recall_bot_id, 40, {101: cam}, joins=joins, voices=(101,))
    drive_null_rebinds(pipe, msgs, bind)
    pipe.finish()
    assert pipe.tracker.candidate_id is None and maps(outs) == [] and flags(outs) == []
    assert not [o for o in outs if isinstance(o, StillOut)]


def test_s9_a_map_candidate_with_a_null_bind_is_never_probed() -> None:
    bind = null_bind(candidate_map=(CandidateMapRow(101, "candidate", "rule", T0 - 60_000),))
    pipe, outs, bind = build(bind)
    msgs = cam_call(bind.recall_bot_id, 30, {101: face()}, joins=[(0, "join", 101, False)], voices=(101,))
    targets: list[set[int]] = []

    def check() -> None:
        assert pipe.tracker.probe_target() is None
        targets.append(pipe.tracker.analysis_targets())

    drive_null_rebinds(pipe, msgs, bind, check=check)
    assert pipe.probe_samples == 0 and pipe.frames_analysed > 0 and targets[-1] == {101}
    assert maps(outs) == []  # the candidate is the map's; nothing new to write


def test_s9_the_identity_summary_has_closed_fields_only() -> None:
    import io
    import json

    from r1_watch.log import StructuredLogger, _key_allowed, _value_allowed

    pipe, _outs, bind = build(null_bind())
    msgs = cam_call(bind.recall_bot_id, 30, {101: face()}, joins=[(0, "join", 101, False)], voices=(101, UNLISTED))
    drive_null_rebinds(pipe, msgs, bind)
    pipe.finish()
    summary = pipe.identity_summary()
    for key, value in summary.items():
        assert _key_allowed(key) and _value_allowed(value) is not None, key
        assert "participant" not in key and "name" not in key and "id" not in key, key
    assert summary == {
        "people_seen": 1,
        "webcam_streams": 1,
        "unlisted_audio": 1,
        "probe_samples": summary["probe_samples"],
        "probe_faces": summary["probe_faces"],
        "probe_src_px": summary["probe_src_px"],
        "probe_face_px": summary["probe_face_px"],
        "established": True,
        "bot_known": False,
        "interviewer_ref": False,
    }
    assert summary["probe_faces"] == summary["probe_samples"] >= FACE_PROOF_SAMPLES
    assert summary["probe_src_px"] > 0 and summary["probe_face_px"] >= FACE_PROOF_MIN_PX
    buf = io.StringIO()
    record = StructuredLogger(stream=buf).info("r1_watch_identity_summary", **summary)
    assert "dropped" not in record and json.loads(buf.getvalue())["event"] == "r1_watch_identity_summary"
