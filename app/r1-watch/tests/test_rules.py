"""Every live rule as a pure state machine over synthetic timelines (section 7 default thresholds)."""

from __future__ import annotations

import itertools

from r1_watch.contracts import effective_rules
from r1_watch.observations import Face, FaceSample
from r1_watch.rules import (
    Baseline,
    EyesAwayRule,
    FaceAbsentRule,
    FacesMultipleRule,
    HeadTurnedRule,
    LipMovementRule,
    OtherSpeechRule,
    StillFaceRule,
    TimedSample,
)
from r1_watch.vad import Answer, VoicedRun

RULES = effective_rules({})
_ids = itertools.count(1)


def ids() -> str:
    return f"det-{next(_ids)}"


def make(cls, rule_id: str, **kw):  # type: ignore[no-untyped-def]
    return cls(RULES[rule_id].thresholds, 101, lambda: "candidate", ids, **kw)


def face(cx: float = 0.5, cy: float = 0.45, h: float = 0.35, conf: float | None = 0.95, **kw: float) -> Face:
    base = dict(yaw=0.0, pitch=0.0, roll=0.0, eye_h=0.0, eye_v=0.0, eye_px=40.0, ear=0.3, lip_open=0.02)
    base.update(kw)
    return Face(cx=cx, cy=cy, w=h * 0.75, h=h, conf=conf, height_px=h * 720, **base)  # type: ignore[arg-type]


def sample(t: int, faces: list[Face], full: bool = True, in_view: int | None = None, excluded: str | None = None) -> TimedSample:
    s = FaceSample(t, tuple(faces), full, 1280, 720)
    return TimedSample(s, len(faces) if in_view is None else in_view, excluded)


def feed(rule, seq):  # type: ignore[no-untyped-def]
    events = []
    for ts in seq:
        events += rule.on_sample(ts)
    return events


# ── face_absent (addendum A1: 5 s) ─────────────────────────────────────────


def test_face_absent_starts_after_five_seconds_and_ends_when_the_face_is_back() -> None:
    rule = make(FaceAbsentRule, "face_absent")
    seq = [sample(t, [face()]) for t in range(0, 10_000, 500)]
    seq += [sample(t, []) for t in range(10_000, 25_000, 500)]
    seq += [sample(t, [face()]) for t in range(25_000, 30_000, 500)]
    events = feed(rule, seq)
    assert [e.kind for e in events] == ["start", "end"]
    start, end = events
    assert start.episode.started_ms == 10_000
    assert end.episode.ended_ms == 25_000 and end.episode.measured["ended_by"] == "face_back"
    assert end.episode.measured["duration_s"] == 15.0


def test_face_absent_detects_within_the_owner_target() -> None:
    rule = make(FaceAbsentRule, "face_absent")
    first_start_at = None
    for t in range(0, 30_000, 500):
        faces = [] if t >= 10_000 else [face()]
        if rule.on_sample(sample(t, faces)) and first_start_at is None:
            first_start_at = t
    assert first_start_at is not None and 5_000 <= first_start_at - 10_000 <= 8_000


def test_four_seconds_away_is_not_an_episode() -> None:
    rule = make(FaceAbsentRule, "face_absent")
    seq = [sample(t, [face()]) for t in range(0, 10_000, 500)]
    seq += [sample(t, []) for t in range(10_000, 14_000, 500)]
    seq += [sample(t, [face()]) for t in range(14_000, 20_000, 500)]
    assert feed(rule, seq) == []


def test_low_frame_coverage_never_starts_and_camera_off_ends() -> None:
    rule = make(FaceAbsentRule, "face_absent")
    # one sample every 2 s: 30% coverage of the 5 s window
    assert feed(rule, [sample(t, []) for t in range(0, 30_000, 2_000)]) == []
    rule = make(FaceAbsentRule, "face_absent")
    events = feed(rule, [sample(t, []) for t in range(0, 8_000, 500)])
    assert [e.kind for e in events] == ["start"]
    out = rule.on_tick(12_000, camera_on=False)
    assert out[0].kind == "end" and out[0].episode.measured["ended_by"] == "camera_off"


def test_a_weak_detection_is_not_a_face() -> None:
    rule = make(FaceAbsentRule, "face_absent")
    events = feed(rule, [sample(t, [face(conf=0.35)]) for t in range(0, 8_000, 500)])
    assert [e.kind for e in events] == ["start"]


# ── faces_multiple ─────────────────────────────────────────────────────────


def test_faces_multiple_needs_five_of_six_and_ends_on_four_of_five_singles() -> None:
    rule = make(FacesMultipleRule, "faces_multiple")
    two = [face(), face(cx=0.2, h=0.15)]
    seq = [sample(t, [face()]) for t in range(0, 3_000, 500)]
    seq += [sample(t, two) for t in range(3_000, 8_000, 500)]
    seq += [sample(t, [face()]) for t in range(8_000, 12_000, 500)]
    events = feed(rule, seq)
    assert [e.kind for e in events] == ["start", "end"]
    assert events[0].episode.started_ms == 3_000 and events[0].episode.measured["faces_max"] == 2
    assert events[1].episode.ended_ms == 8_000


def test_small_or_unsure_second_faces_do_not_count() -> None:
    rule = make(FacesMultipleRule, "faces_multiple")
    tiny = [face(), face(cx=0.1, h=0.03)]
    unsure = [face(), face(cx=0.1, h=0.2, conf=0.5)]
    landmark_only = [face(), face(cx=0.1, h=0.2, conf=None)]
    seq = [sample(t, tiny) for t in range(0, 4_000, 500)]
    seq += [sample(t, unsure) for t in range(4_000, 8_000, 500)]
    seq += [sample(t, landmark_only) for t in range(8_000, 12_000, 500)]
    assert feed(rule, seq) == []


def test_crop_samples_never_count_faces() -> None:
    rule = make(FacesMultipleRule, "faces_multiple")
    two = [face(), face(cx=0.2, h=0.15)]
    assert feed(rule, [sample(t, two, full=False) for t in range(0, 10_000, 200)]) == []


# ── still_face_in_view ─────────────────────────────────────────────────────


def test_a_picture_in_the_background_is_still_and_stops_counting_as_a_second_person() -> None:
    still = make(StillFaceRule, "still_face_in_view")
    multi = make(FacesMultipleRule, "faces_multiple", is_still=still.is_still)
    poster = face(cx=0.85, cy=0.2, h=0.12)
    events = []
    for i, t in enumerate(range(0, 70_000, 500)):
        me = face(cx=0.5 + 0.02 * ((i // 4) % 3), cy=0.45)  # the candidate moves about
        ts = sample(t, [me, poster])
        events += still.on_sample(ts)
        events += multi.on_sample(ts)
    kinds = [(e.episode.rule_id, e.kind) for e in events]
    assert ("still_face_in_view", "start") in kinds
    st = next(e for e in events if e.episode.rule_id == "still_face_in_view")
    assert st.episode.started_ms == 0 and st.episode.measured["still_s"] >= 60
    # faces_multiple fired before the picture was known to be still, and ended once it was
    assert ("faces_multiple", "start") in kinds and ("faces_multiple", "end") in kinds
    end = still.close(80_000)
    assert end and end[0].episode.measured["ended_by"] == "call_end"


def test_a_moving_second_person_is_never_still() -> None:
    still = make(StillFaceRule, "still_face_in_view")
    events = []
    for i, t in enumerate(range(0, 90_000, 500)):
        other = face(cx=0.2 + 0.03 * (i % 2), cy=0.3, h=0.12)
        events += still.on_sample(sample(t, [face(), other]))
    assert events == []


# ── per-answer rules ───────────────────────────────────────────────────────


def answer(start: int, end: int, runs: list[tuple[int, int]] | None = None) -> Answer:
    rs = [VoicedRun(s, e) for s, e in (runs or [(start, end)])]
    return Answer(start, end, rs)


def baseline_ready(yaw: float = 0.0, pitch: float = 0.0, eh: float = 0.0, ev: float = 0.0) -> Baseline:
    b = Baseline()
    for t in range(0, 92_000, 500):
        b.collect(sample(t, [face(yaw=yaw, pitch=pitch, eye_h=eh, eye_v=ev)]), speaking=True)
    assert b.status == "ready"
    return b


def test_baseline_needs_single_face_speech_and_ignores_exclusions() -> None:
    b = Baseline()
    for t in range(0, 60_000, 500):
        b.collect(sample(t, [face(yaw=10)]), speaking=False)
        b.collect(sample(t, [face(yaw=10), face(cx=0.1)]), speaking=True)
        b.collect(sample(t, [face(yaw=10)], excluded="share"), speaking=True)
    assert b.status == "none" and b.pose() == (0.0, 0.0)
    for t in range(0, 12_000, 500):
        b.collect(sample(t, [face(yaw=10, pitch=-5)]), speaking=True)
    assert b.status == "provisional" and b.pose() == (10, -5)


def test_head_turned_while_speaking() -> None:
    rule = make(HeadTurnedRule, "head_turned_while_speaking")
    b = baseline_ready(yaw=5)
    seq = [sample(t, [face(yaw=5 + (40 if 102_000 <= t < 112_000 else 0))]) for t in range(100_000, 114_000, 500)]
    events = rule.on_answer(answer(100_000, 114_000), seq, b)
    assert len(events) == 1 and events[0].kind == "complete"
    m = events[0].episode.measured
    assert m["turned_s"] == 10.0 and m["baseline"] == "ready" and m["yaw_delta_med_deg"] == 40.0


def test_head_turn_measured_against_the_candidates_own_baseline() -> None:
    rule = make(HeadTurnedRule, "head_turned_while_speaking")
    side_camera = baseline_ready(yaw=35)
    seq = [sample(t, [face(yaw=35)]) for t in range(100_000, 115_000, 500)]
    assert rule.on_answer(answer(100_000, 115_000), seq, side_camera) == []


def test_head_turn_short_answers_and_exclusions_do_not_count() -> None:
    rule = make(HeadTurnedRule, "head_turned_while_speaking")
    b = baseline_ready()
    turned = [sample(t, [face(yaw=50)]) for t in range(0, 9_000, 500)]
    assert rule.on_answer(answer(0, 9_000), turned, b) == []  # under 10 s of speech
    sharing = [sample(t, [face(yaw=50)], excluded="share") for t in range(0, 20_000, 500)]
    assert rule.on_answer(answer(0, 20_000), sharing, b) == []


def test_eyes_away_while_speaking_with_blinks_small_eyes_and_head_limits() -> None:
    rule = make(EyesAwayRule, "eyes_away_while_speaking")
    b = baseline_ready()
    seq = []
    for i, t in enumerate(range(0, 12_000, 200)):
        if i % 10 == 0:
            seq.append(sample(t, [face(eye_h=0.3, ear=0.1)], full=False, in_view=1))  # blink
        else:
            seq.append(sample(t, [face(eye_h=0.3)], full=False, in_view=1))
    events = rule.on_answer(answer(0, 12_000), seq, b)
    assert len(events) == 1
    m = events[0].episode.measured
    assert m["blink_samples"] == 6 and m["away_ratio"] == 1.0
    small = [sample(t, [face(eye_h=0.3, eye_px=12)]) for t in range(0, 12_000, 200)]
    assert rule.on_answer(answer(0, 12_000), small, b) == []
    head = [sample(t, [face(eye_h=0.3, yaw=30)]) for t in range(0, 12_000, 200)]
    assert rule.on_answer(answer(0, 12_000), head, b) == []


def test_speech_without_lip_movement() -> None:
    rule = make(LipMovementRule, "speech_without_lip_movement")
    b = Baseline()
    still_lips = [sample(t, [face(lip_open=0.02)], full=False, in_view=1) for t in range(0, 8_000, 200)]
    events = rule.on_answer(answer(0, 8_000), still_lips, b)
    assert len(events) == 1 and events[0].episode.measured["lip_moving_ratio"] == 0.0
    talking = [sample(t, [face(lip_open=0.14 if i % 2 else 0.03)], full=False, in_view=1) for i, t in enumerate(range(0, 8_000, 200))]
    assert rule.on_answer(answer(0, 8_000), talking, b) == []


def test_lip_rule_needs_one_big_enough_face_and_enough_coverage() -> None:
    rule = make(LipMovementRule, "speech_without_lip_movement")
    b = Baseline()
    two = [sample(t, [face(lip_open=0.02)], full=False, in_view=2) for t in range(0, 8_000, 200)]
    assert rule.on_answer(answer(0, 8_000), two, b) == []
    tiny = [sample(t, [face(h=0.1, lip_open=0.02)], full=False, in_view=1) for t in range(0, 8_000, 200)]
    assert rule.on_answer(answer(0, 8_000), tiny, b) == []
    sparse = [sample(t, [face(lip_open=0.02)], full=False, in_view=1) for t in range(0, 8_000, 2_000)]
    assert rule.on_answer(answer(0, 8_000), sparse, b) == []
    # only the voiced runs count, not the pauses inside the answer
    gappy = [sample(t, [face(lip_open=0.02)], full=False, in_view=1) for t in range(0, 12_000, 200)]
    assert rule.on_answer(answer(0, 12_000, [(0, 2_000), (3_000, 5_000)]), gappy, b) == []


# ── other_participant_speech ───────────────────────────────────────────────


def test_other_participant_speech_starts_at_five_seconds_in_a_minute_and_ends_after_quiet() -> None:
    rule = make(OtherSpeechRule, "other_participant_speech")
    events = []
    for s in range(0, 6):
        events += rule.on_run(VoicedRun(s * 10_000, s * 10_000 + 1_000))
    assert [e.kind for e in events] == ["start"]
    assert events[0].episode.started_ms == 0 and events[0].episode.measured["voiced_s"] == 5.0
    assert rule.on_tick(70_000) == []
    end = rule.on_tick(81_000)
    assert end[0].kind == "end" and end[0].episode.ended_ms == 51_000


def test_scattered_short_remarks_never_reach_five_seconds_a_minute() -> None:
    rule = make(OtherSpeechRule, "other_participant_speech")
    events = []
    for s in range(0, 20):
        events += rule.on_run(VoicedRun(s * 15_000, s * 15_000 + 1_000))
    assert events == []


def test_every_measured_value_is_a_number_or_closed_word() -> None:
    from r1_watch.contracts import clean_flat

    rule = make(HeadTurnedRule, "head_turned_while_speaking")
    b = baseline_ready()
    seq = [sample(t, [face(yaw=45)]) for t in range(0, 15_000, 500)]
    m = rule.on_answer(answer(0, 15_000), seq, b)[0].episode.measured
    assert clean_flat(m) == m
