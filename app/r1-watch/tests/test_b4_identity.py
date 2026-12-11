"""Task B4: the sticky-identity scenarios of the independent review (H1, H2), written first.

Scenarios (also listed in the README, "Identity scenarios"):

1. the candidate rejoins under a new id BEFORE the old id leaves;
2. the candidate rejoins under a new id AFTER the old id left;
3. the bot's own id is unknown at first and known later;
4. the bot alone in the call for 2 minutes;
5. a meeting host (an observer) present all along;
6. a co-guest present long before the candidate drops and rejoins;
7. the candidate's id stays gone and only an earlier guest remains (the fallback);
8. a candidate map row (an older socket) that made the bot the candidate.

Socket-level scenarios (lost, superseded on the same machine or on another, two sockets for one
booking, shutdown) are in ``tests/test_b4_server.py``.
"""

from __future__ import annotations

from dataclasses import replace

from identity_helpers import BOT_PID, T0, Seg, build, drive, flags, identity_call, maps

from r1_watch.contracts import CandidateMapRow, parse_iso_ms
from r1_watch.identity import (
    ESTABLISH_MS,
    REJOIN_FALLBACK_MS,
    BotCorrection,
    CandidateTracker,
    MapWrite,
    UnclearChange,
)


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
    pipe.update_bind(replace(bind, bot_participant_id=BOT_PID))
    assert BOT_PID not in pipe._people  # noqa: SLF001 - its decoder and feeder are gone
    pipe.finish()
    assert flags(outs) == [] and maps(outs) == []
