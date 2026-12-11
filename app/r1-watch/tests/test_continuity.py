"""Same-person logic on synthetic similarity timelines and fake embedders (no model, no person)."""

from __future__ import annotations

import numpy as np
import pytest

from r1_watch import continuity as ct
from r1_watch.contracts import RULE_DEFAULTS
from r1_watch.observations import Face, FaceSample
from r1_watch.testing import FakeCropper, FakeFaceEmbedder, FakeVoiceEmbedder, face_spec

T0 = 1_765_000_000_000


def thresholds(rule_id: str, **over: float) -> dict[str, float]:
    t = {k: s.default for k, s in RULE_DEFAULTS[rule_id].thresholds.items()}
    t.update(over)
    return t


def ids() -> object:
    n = iter(range(10_000))
    return lambda: f"det-{next(n)}"


# ── voice_mismatch: 8 of 10 below 0.30 starts, 6 of the last 10 matching ends ──


def voice_rule(**over: float) -> ct.VoiceMismatchRule:
    return ct.VoiceMismatchRule(thresholds("voice_mismatch", **over), None, lambda: "candidate", ids())


def run_voice(rule: ct.VoiceMismatchRule, sims: list[float]) -> list[tuple[str, int]]:
    out = []
    for i, s in enumerate(sims):
        for ev in rule.on_check(T0 + i * 1500, T0 + i * 1500 + 3000, s, 101, {}):
            out.append((ev.kind, i))
    return out


def test_voice_rule_needs_8_of_10_bad_windows() -> None:
    assert run_voice(voice_rule(), [0.8] * 10 + [0.1, 0.1, 0.8] * 8) == []  # at most 7 of any 10
    events = run_voice(voice_rule(), [0.8] * 10 + [0.1] * 8)
    assert events == [("start", 17)]


def test_voice_rule_episode_starts_at_the_first_bad_window_and_ends_on_6_matches() -> None:
    rule = voice_rule()
    events = run_voice(rule, [0.8] * 5 + [0.1] * 12 + [0.9] * 6)
    assert events[0] == ("start", 12)
    assert events[1][0] == "end"
    # 6 of the last 10 windows match only after the 6th matching window
    assert events[1][1] == 5 + 12 + 6 - 1


def test_voice_rule_thresholds_come_from_bind() -> None:
    sims = [0.4] * 12
    assert run_voice(voice_rule(), sims) == []
    assert run_voice(voice_rule(sim=0.5), sims)[0][0] == "start"


# ── face_mismatch: 4 consecutive bad checks start, a matching check ends ────


def test_face_rule_needs_consecutive_bad_checks() -> None:
    rule = ct.FaceMismatchRule(thresholds("face_mismatch"), None, lambda: "candidate", ids())
    sims = [0.6, 0.1, 0.1, 0.1, 0.5, 0.1, 0.1, 0.1, 0.1, 0.2, 0.45]
    events = []
    for i, s in enumerate(sims):
        for ev in rule.on_check(T0 + i * 10_000, s, 180.0, 101, {}):
            events.append((ev.kind, i, ev.episode.started_ms))
    assert events[0] == ("start", 8, T0 + 50_000)
    assert events[1][:2] == ("end", 10)
    assert events[1][0] == "end"


# ── fusion (addendum A7) ────────────────────────────────────────────────────


def test_fusion_words() -> None:
    other = ct.Timeline()
    assert ct.fuse(other, T0, T0 + 60_000)["other_modality"] == "unavailable"  # no baseline, no checks
    other.enrolled = True
    for i in range(6):
        other.add(ct.Check(T0 + i * 10_000, 0.7, True, 101))
    assert ct.fuse(other, T0, T0 + 60_000) == {"other_modality": "matches", "other_checks": 6, "other_ok_ratio": 1.0}
    other.open_episode(T0 + 30_000)
    assert ct.fuse(other, T0, T0 + 60_000)["other_modality"] == "differs"
    other.close_episode(T0 + 40_000)
    assert ct.fuse(other, T0 + 41_000, T0 + 60_000)["other_modality"] == "matches"  # no overlap
    mixed = ct.Timeline()
    mixed.enrolled = True
    for i in range(4):
        mixed.add(ct.Check(T0 + i, 0.1, False, 101))
    assert ct.fuse(mixed, T0, T0 + 10)["other_modality"] == "unavailable"  # inconclusive, no episode


# ── the hub with fake embedders ─────────────────────────────────────────────


def tone(freq: float, n: int = 512, t0: int = 0) -> np.ndarray:
    t = (np.arange(n) + t0) / 16000
    return (0.3 * np.sin(2 * np.pi * freq * t)).astype(np.float32)


def hub(**kw: object) -> ct.IdentityHub:
    rules = {r: thresholds(r) for r in ("voice_mismatch", "face_mismatch", "identity_after_rejoin")}
    args: dict[str, object] = {
        "voice_embedder": FakeVoiceEmbedder(),
        "face_embedder": FakeFaceEmbedder(),
        "face_cropper": FakeCropper(),
        "restarted": False,
        "video": True,
        "engine_word": "ecapa",
    }
    args.update(kw)
    return ct.IdentityHub(rules, ids(), **args)  # type: ignore[arg-type]


def speak(h: ct.IdentityHub, pid: int, role: str, start_ms: int, seconds: float, freq: float, *, bot_freq: float | None = None) -> list:
    out = []
    frames = int(seconds * 1000 / 32)
    for i in range(frames):
        t = start_ms + i * 32
        h.on_audio_frame(pid, role, t, tone(freq, t0=i * 512), True)
        if bot_freq is not None:
            h.on_bot_frame(t, tone(bot_freq, t0=i * 512), True)
        if i % 8 == 0:
            out += h.tick(t)
    out += h.tick(start_ms + frames * 32 + 2000)
    return out


def test_voice_enrolment_needs_45_s_of_net_speech_then_keeps_only_a_centroid() -> None:
    h = hub()
    h.set_candidate(101, T0)
    speak(h, 101, "candidate", T0, 40, 220)
    assert h.voice_status == "collecting" and h.enrol_words()[1] == "insufficient"
    speak(h, 101, "candidate", T0 + 41_000, 8, 220)
    assert h.voice_status == "done" and h.enrol_words()[1] == "done"
    assert h.enrol_windows >= ct.VOICE_ENROL_MIN_WINDOWS and h.enrol_sim_med == pytest.approx(1.0)
    assert h._enrol == [] and h._centroid is not None  # window embeddings dropped, centroid kept
    h.finish(T0 + 100_000)
    assert not h.has_templates()  # everything dropped at the end of the call


def test_voice_enrolment_is_insufficient_by_minute_8() -> None:
    h = hub()
    h.set_candidate(101, T0)
    speak(h, 101, "candidate", T0, 20, 220)
    h.tick(T0 + 8 * 60_000 + 1)
    assert h.voice_status == "insufficient" and h.enrol_words()[1] == "insufficient"
    speak(h, 101, "candidate", T0 + 8 * 60_000 + 10, 60, 220)
    assert h.voice_status == "insufficient"  # strict: a late baseline could enrol someone else


def test_a_takeover_by_another_voice_raises_voice_mismatch() -> None:
    h = hub()
    h.set_candidate(101, T0)
    speak(h, 101, "candidate", T0, 50, 220)
    out = speak(h, 101, "candidate", T0 + 60_000, 20, 330)
    starts = [e for e in out if isinstance(e, ct.RuleEvent) and e.kind == "start"]
    assert len(starts) == 1 and starts[0].episode.rule_id == "voice_mismatch"
    m = starts[0].episode.measured
    assert m["bad_windows"] >= 8 and m["sim_med"] < 0.3 and m["engine"] == "ecapa" and m["enrol"] == "done"
    assert all(isinstance(v, (int, float, str)) for v in m.values())  # numbers and words only


def test_echo_of_the_interviewer_is_dropped_by_time_overlap() -> None:
    h = hub()
    h.set_candidate(101, T0)
    speak(h, 101, "candidate", T0, 50, 220)
    # Lexy's voice (400 Hz) comes back through the candidate's microphone while she speaks
    out = speak(h, 101, "candidate", T0 + 60_000, 20, 400, bot_freq=400)
    assert not [e for e in out if isinstance(e, ct.RuleEvent)]
    assert h.echo_overlap_dropped > 0


def test_echo_bank_built_live_from_the_bot_stream_drops_late_echo() -> None:
    h = hub()
    h.set_candidate(101, T0)
    speak(h, 101, "candidate", T0, 50, 220)
    for i in range(int(12_000 / 32)):  # the bot speaks alone: its voice enters the live bank
        t = T0 + 55_000 + i * 32
        h.on_bot_frame(t, tone(400, t0=i * 512), True)
    assert len(h._bot_bank) >= 2
    # her voice later leaks into the candidate's stream with no simultaneous bot frames
    out = speak(h, 101, "candidate", T0 + 120_000, 20, 400)
    assert not [e for e in out if isinstance(e, ct.RuleEvent)] and h.echo_bank_dropped > 0
    assert h._voice_extra()["echo_ref"] == "live"


def face_sample(t: int, who: int = 1, *, yaw: float = 0.0, height_px: float = 250.0, sharp: float = 120.0) -> tuple[object, FaceSample]:
    spec = face_spec(who=who, yaw=yaw, height_px=height_px, sharp=sharp)

    class Img:
        faces = [spec]

    frame = type("F", (), {"image": Img(), "width": 1280, "height": 720, "t_ms": t})()
    f = Face(
        cx=spec["cx"],
        cy=spec["cy"],
        w=spec["w"],
        h=spec["h"],
        conf=0.95,
        height_px=height_px,
        yaw=yaw,
        pitch=0.0,
        ear=0.3,
        kps=tuple(spec["kps"]),
    )
    return frame, FaceSample(t, (f,), True, 1280, 720)


def show(h: ct.IdentityHub, pid: int, role: str, start: int, seconds: int, who: int, **kw: float) -> list:
    out = []
    for i in range(seconds * 2):
        frame, sample = face_sample(start + i * 500, who, **kw)
        out += h.on_face_sample(pid, role, frame, sample, 1)  # type: ignore[arg-type]
        out += h.tick(start + i * 500)
    return out


def test_face_gallery_of_8_good_crops_then_a_check_every_10_s() -> None:
    h = hub()
    h.set_candidate(101, T0)
    show(h, 101, "candidate", T0, 85, 1)
    assert h.face_status == "done" and len(h._gallery) == 8
    before = h.face_checks
    show(h, 101, "candidate", T0 + 86_000, 40, 1)
    assert 3 <= h.face_checks - before <= 5  # one check per 10 s slot


def test_quality_gates_keep_turned_small_or_blurred_faces_out() -> None:
    for kw in ({"yaw": 40.0}, {"height_px": 60.0}, {"sharp": 5.0}):
        h = hub()
        h.set_candidate(101, T0)
        show(h, 101, "candidate", T0, 60, 1, **kw)
        assert h._gallery == [] and h.face_status == "collecting"


def test_a_different_face_raises_face_mismatch_after_4_checks_and_fuses_with_voice() -> None:
    h = hub()
    h.set_candidate(101, T0)
    speak(h, 101, "candidate", T0, 50, 220)
    show(h, 101, "candidate", T0, 90, 1)
    # both modalities change at the same time: the face episode sees the voice episode open
    out = speak(h, 101, "candidate", T0 + 100_000, 20, 330)
    out += show(h, 101, "candidate", T0 + 100_000, 50, 2)
    starts = {e.episode.rule_id: e for e in out if isinstance(e, ct.RuleEvent) and e.kind == "start"}
    assert set(starts) == {"voice_mismatch", "face_mismatch"}
    fm = starts["face_mismatch"].episode.measured
    assert fm["bad_checks"] == 4 and fm["gallery_n"] == 8 and fm["face_px_med"] == 250.0
    assert fm["other_modality"] == "differs"


def test_rejoin_match_by_face_makes_the_new_id_the_candidate() -> None:
    h = hub()
    h.set_candidate(101, T0)
    show(h, 101, "candidate", T0, 90, 1)
    h.add_provisional(102, T0 + 100_000)
    out = show(h, 102, "provisional", T0 + 101_000, 10, 1)
    decisions = [e for e in out if isinstance(e, ct.RejoinDecision)]
    assert decisions == [ct.RejoinDecision(102, "face", decisions[0].t_ms)]
    assert decisions[0].t_ms - (T0 + 100_000) <= 30_000


def test_rejoin_no_match_raises_identity_after_rejoin_with_both_modalities() -> None:
    h = hub()
    h.set_candidate(101, T0)
    speak(h, 101, "candidate", T0, 50, 220)
    show(h, 101, "candidate", T0, 90, 1)
    h.add_provisional(102, T0 + 100_000)
    out = show(h, 102, "provisional", T0 + 101_000, 10, 2)
    assert not [e for e in out if isinstance(e, (ct.RejoinDecision, ct.RuleEvent))]  # waits for the voice
    out = speak(h, 102, "provisional", T0 + 112_000, 20, 330)
    flags = [e for e in out if isinstance(e, ct.RuleEvent)]
    assert len(flags) == 1 and flags[0].kind == "complete" and flags[0].episode.rule_id == "identity_after_rejoin"
    m = flags[0].episode.measured
    assert (m["face_result"], m["voice_result"], m["other_modality"]) == ("differ", "differ", "differs")
    assert flags[0].episode.participant_id == 102 and flags[0].episode.role == "provisional"


def test_several_new_ids_only_the_matching_one_is_the_candidate() -> None:
    h = hub()
    h.set_candidate(101, T0)
    show(h, 101, "candidate", T0, 90, 1)
    h.add_provisional(102, T0 + 100_000)
    h.add_provisional(103, T0 + 100_000)
    out = show(h, 102, "provisional", T0 + 101_000, 8, 3)
    out += show(h, 103, "provisional", T0 + 101_000, 8, 1)
    decisions = [e for e in out if isinstance(e, ct.RejoinDecision)]
    assert [d.participant_id for d in decisions] == [103]


def test_after_a_restart_the_rejoin_decision_stays_open() -> None:
    h = hub(restarted=True)
    h.set_candidate(101, None)
    show(h, 101, "candidate", T0, 90, 1)
    assert h.enrol_words() == ("restarted", "restarted")
    h.add_provisional(102, T0 + 100_000)
    out = show(h, 102, "provisional", T0 + 101_000, 40, 2) + show(h, 102, "provisional", T0 + 141_000, 40, 1)
    assert not [e for e in out if isinstance(e, (ct.RejoinDecision, ct.RuleEvent))]


def test_engines_off_report_off_and_never_flag() -> None:
    h = hub(voice_embedder=None, face_embedder=None, face_cropper=None)
    h.set_candidate(101, T0)
    assert h.enrol_words() == ("off", "off")
    assert speak(h, 101, "candidate", T0, 60, 220) == [] and show(h, 101, "candidate", T0, 60, 1) == []
