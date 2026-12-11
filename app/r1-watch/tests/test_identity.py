"""The sticky candidate rule (design section 2), including parity with media.ts r1MeetMediaCandidate."""

from __future__ import annotations

from r1_watch.contracts import CandidateMapRow
from r1_watch.identity import (
    ESTABLISH_MS,
    UNCLEAR_MS,
    CandidateTracker,
    MapWrite,
    ParticipantEvent,
    UnclearChange,
    pre_enrolment_candidate,
)


def join(pid: int | None, is_host: bool | None = None) -> ParticipantEvent:
    return ParticipantEvent("join", pid, is_host)


def leave(pid: int | None) -> ParticipantEvent:
    return ParticipantEvent("leave", pid)


def test_parity_with_the_api_rule() -> None:
    # The exact cases of app/api/src/__tests__/r1-meet-media.test.ts ("the candidate and the newest state").
    assert pre_enrolment_candidate([], None) is None
    assert pre_enrolment_candidate([join(5)], None) == 5
    assert pre_enrolment_candidate([join(5), join(9)], 9) == 5
    assert pre_enrolment_candidate([join(5), join(6)], None) is None
    assert pre_enrolment_candidate([join(5), join(6, True)], None) == 5
    assert pre_enrolment_candidate([join(7), leave(5), join(5)], None) == 7
    assert pre_enrolment_candidate([leave(5), join(5)], None) is None
    # Extra: null ids never count; the newest join's host flag decides.
    assert pre_enrolment_candidate([join(None), join(5)], None) == 5
    assert pre_enrolment_candidate([join(5, False), join(6, True), join(5, True)], None) == 5


def tracker() -> CandidateTracker:
    """A tracker that knows the bot's id (900), like a bind that carries it."""
    tr = CandidateTracker()
    tr.set_bot_participant(900, 0)
    return tr


def arrive(tr: CandidateTracker, pid: int, t_ms: int, is_host: bool = False) -> list[object]:
    """A join plus the participant's own media (a candidate needs media of its own, H2)."""
    return tr.on_join(pid, is_host, False, t_ms) + tr.on_media(pid, is_host, "video", t_ms)


def writes(outputs: list[object]) -> list[MapWrite]:
    return [o for o in outputs if isinstance(o, MapWrite)]


def test_established_after_ten_continuous_seconds() -> None:
    tr = tracker()
    assert arrive(tr, 101, 0, False) == []
    assert tr.tick(ESTABLISH_MS - 1) == []
    out = writes(tr.tick(ESTABLISH_MS))
    assert out == [MapWrite(101, "candidate", "rule", ESTABLISH_MS)]
    assert tr.candidate_id == 101 and tr.role_of(101) == "candidate"


def test_a_change_of_pick_restarts_the_clock() -> None:
    tr = tracker()
    arrive(tr, 101, 0, False)
    arrive(tr, 102, 5_000, False)  # two guests: nobody
    tr.on_leave(102, 6_000)  # back to one: the clock restarts
    assert tr.tick(6_000 + ESTABLISH_MS - 1) == []
    assert writes(tr.tick(6_000 + ESTABLISH_MS))[0].participant_id == 101


def test_joiners_are_other_or_host_and_checks_continue_on_the_candidate() -> None:
    tr = tracker()
    arrive(tr, 101, 0, False)
    tr.tick(ESTABLISH_MS)
    out = writes(arrive(tr, 102, 20_000, False))
    assert out == [MapWrite(102, "other", "rule", 20_000)]
    assert writes(arrive(tr, 103, 21_000, True)) == [MapWrite(103, "host", "rule", 21_000)]
    assert tr.analysis_targets() == {101}
    assert tr.others_present() == {102, 103}


def test_evasion_guest_does_not_become_the_candidate() -> None:
    tr = tracker()
    arrive(tr, 101, 0, False)
    tr.tick(ESTABLISH_MS)
    arrive(tr, 102, 15_000, False)
    tr.tick(60_000)
    assert tr.candidate_id == 101 and tr.role_of(102) == "other"


def test_rejoin_with_a_new_id_is_provisional_and_still_analysed() -> None:
    tr = tracker()
    arrive(tr, 101, 0, False)
    tr.tick(ESTABLISH_MS)
    tr.on_leave(101, 30_000)
    out = writes(arrive(tr, 205, 35_000, False))
    assert out == [MapWrite(205, "provisional", "rule", 35_000)]
    assert tr.role_of(205) == "provisional" and tr.analysis_targets() == {205}
    # The same id coming back is simply the candidate again.
    arrive(tr, 101, 40_000, False)
    assert tr.role_of(101) == "candidate" and tr.analysis_targets() == {101, 205}


def test_host_joining_while_the_candidate_is_away_is_host_not_provisional() -> None:
    tr = tracker()
    arrive(tr, 101, 0, False)
    tr.tick(ESTABLISH_MS)
    tr.on_leave(101, 30_000)
    assert writes(arrive(tr, 300, 31_000, True)) == [MapWrite(300, "host", "rule", 31_000)]


def test_unclear_from_the_first_second_then_resolved() -> None:
    tr = tracker()
    arrive(tr, 101, 0, False)
    arrive(tr, 102, 0, False)
    assert tr.analysis_targets() == {101, 102}
    assert tr.role_of(101) == "provisional"
    starts = [o for o in tr.tick(UNCLEAR_MS) if isinstance(o, UnclearChange)]
    assert starts == [UnclearChange("start", 0, 101, 2, 2)]
    ends = [o for o in tr.on_leave(102, 20_000) + tr.tick(20_000) if isinstance(o, UnclearChange)]
    assert ends and ends[0].kind == "end"
    assert tr.ambiguous_ms == 20_000
    assert writes(tr.tick(20_000 + ESTABLISH_MS))[0].participant_id == 101


def test_bot_is_never_a_human() -> None:
    tr = tracker()
    tr.set_bot_participant(900)
    tr.on_join(900, False, None, 0)
    tr.on_join(5, False, True, 0)  # Recall says is_bot
    arrive(tr, 101, 0, False)
    assert tr.present() == {101}
    assert writes(tr.tick(ESTABLISH_MS))[0].participant_id == 101
    assert tr.role_of(900) is None and tr.is_bot(5)


def test_map_from_bind_keeps_identity_sticky_across_a_reconnect() -> None:
    tr = tracker()
    tr.load_map(
        [
            CandidateMapRow(101, "candidate", "rule", 1_000),
            CandidateMapRow(102, "other", "rule", 2_000),
            CandidateMapRow(102, "other", "rule", 1_500),
        ]
    )
    assert tr.candidate_id == 101
    # After a reconnect no joins are replayed: media makes them present.
    tr.on_media(101, False, "video", 50_000)
    tr.on_media(102, False, "audio", 50_000)
    assert tr.analysis_targets() == {101} and tr.others_present() == {102}


def test_audio_from_an_unknown_id_does_not_create_a_human() -> None:
    tr = tracker()
    assert tr.on_media(777, False, "audio", 0) == []
    assert tr.present() == set()
    tr.on_media(101, False, "video", 0)
    assert tr.present() == {101}
