"""Independent tests of A1's live identity hub (W-S1, W-S2, W-V1..W-V4, W-F1, W-N1).

Written from design-v2 PACKET A1, not from the builder's code. The hub is driven directly with
synthetic audio frames (a tone per "voice"), face samples (a fake identity per "face") and lip
openings. A test-only voice embedder maps each tone to an exactly known speaker vector, so the
similarities are the ones a scenario needs (own 1.0, someone else 0.0, a drifted own voice 0.28).
No person's data anywhere.
"""

from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass
from typing import Any

import numpy as np
import pytest

from r1_watch import continuity as ct
from r1_watch.contracts import RULE_DEFAULTS, IdentityRule
from r1_watch.observations import Face, FaceSample
from r1_watch.rules import RuleEvent, TimedSample
from r1_watch.testing import FakeCropper, FakeFaceEmbedder, face_spec

T0 = 1_765_000_000_000
PID = 101

# ── voices with known similarities ───────────────────────────────────────────────────────────────

A_HZ, B_HZ, D1_HZ, D2_HZ, D3_HZ, NOISE_HZ, BOT_HZ, A_NOISY_HZ = 220, 330, 260, 280, 300, 510, 400, 240
_BASIS = np.linalg.qr(np.random.default_rng(7).standard_normal((192, 12)))[0].T.astype(np.float32)


def _mix(own: float, other: int) -> np.ndarray:
    v = own * _BASIS[0] + math.sqrt(1 - own * own) * _BASIS[other]
    return (v / np.linalg.norm(v)).astype(np.float32)


VOICES: dict[int, np.ndarray] = {
    A_HZ // 10: _BASIS[0],  # the candidate
    B_HZ // 10: _BASIS[1],  # someone else (cos 0 with the candidate)
    D1_HZ // 10: _mix(0.28, 2),  # the candidate on a new headset: cos 0.28 with the template (under 0.30)
    D2_HZ // 10: _mix(0.28, 3),
    D3_HZ // 10: _mix(0.28, 4),
    NOISE_HZ // 10: _BASIS[5],  # a noise burst the VAD let through
    BOT_HZ // 10: _BASIS[6],  # Lexy
    A_NOISY_HZ // 10: _mix(0.45, 7),  # the candidate in a noisy room: lower, still above 0.30
    350 // 10: _mix(0.24, 8),  # just under the adaptation floor (0.30 - 0.05 = 0.25)
    370 // 10: _mix(0.26, 9),  # just over it
    450 // 10: _mix(0.15, 10),  # a similar-sounding helper, well under the floor
}
UNDER_HZ, OVER_HZ, HELPER_HZ = 350, 370, 450


class KnownVoices:
    """A window's dominant tone (10 Hz bins) -> its speaker vector above."""

    name = "known_voices"
    window_samples = 48_000

    def __init__(self) -> None:
        self.calls = 0

    def warm_up(self) -> None:
        return None

    def embed(self, wav: np.ndarray) -> np.ndarray:
        self.calls += 1
        spec = np.abs(np.fft.rfft(wav.astype(np.float64)))
        hz = (int(np.argmax(spec[1:])) + 1) * 16_000 / len(wav)
        key = int(round(hz / 10.0))
        vec = VOICES.get(key)
        if vec is None:
            rng = np.random.default_rng(90_000 + key)
            vec = rng.standard_normal(192).astype(np.float32)
            vec /= np.linalg.norm(vec)
        return vec


def cos(a: np.ndarray, b: np.ndarray) -> float:
    return float(np.dot(a, b) / (np.linalg.norm(a) * np.linalg.norm(b)))


# ── hubs ─────────────────────────────────────────────────────────────────────────────────────────


def thresholds(rule_id: str) -> dict[str, float]:
    return {k: s.default for k, s in RULE_DEFAULTS[rule_id].thresholds.items()}


def ids() -> Any:
    n = iter(range(100_000))
    return lambda: f"det-{next(n)}"


RULES = {r: thresholds(r) for r in ("voice_mismatch", "face_mismatch", "identity_after_rejoin")}


def live_hub(
    *, enrol: str = "on", face: str = "log", voice: str = "log", lips: str = "log", video: bool = True, **rule: Any
) -> ct.IdentityHub:
    cfg = ct.IdentityCfg(IdentityRule(**rule), face, voice, lips, enrol)
    fast = face != "off"
    h = ct.IdentityHub(
        RULES,
        ids(),
        voice_embedder=KnownVoices(),
        face_embedder=FakeFaceEmbedder(),
        face_cropper=FakeCropper(),
        restarted=False,
        video=video,
        engine_word="ecapa",
        face_slot_ms=cfg.rule.face_slot_ms if fast else ct.FACE_SLOT_MS,
        face_enrol_slot_ms=cfg.rule.face_enrol_slot_ms if fast else None,
        live=True,
        identity_cfg=cfg,
    )
    h.set_candidate(PID, T0)
    return h


def plain_hub() -> ct.IdentityHub:
    h = ct.IdentityHub(
        RULES,
        ids(),
        voice_embedder=KnownVoices(),
        face_embedder=FakeFaceEmbedder(),
        face_cropper=FakeCropper(),
        restarted=False,
        video=True,
        engine_word="ecapa",
    )
    h.set_candidate(PID, T0)
    return h


# ── a synthetic call driving one hub ────────────────────────────────────────────────────────────


class _Img:
    def __init__(self, faces: list[dict[str, float]]) -> None:
        self.faces = faces


@dataclass
class _Frame:
    image: _Img
    t_ms: int
    width: int = 1280
    height: int = 720


def _face(spec: dict[str, Any], lip: float | None, px: float) -> Face:
    return Face(
        cx=spec["cx"],
        cy=spec["cy"],
        w=spec["w"],
        h=spec["h"],
        conf=0.95,
        height_px=px,
        yaw=spec["yaw"],
        pitch=0.0,
        ear=0.3,
        lip_open=lip,
        kps=tuple(spec["kps"]),
    )


class Call:
    """32 ms audio frames on the candidate's stream, a face sample every 200 ms (delivered
    ``lag_ms`` late, as a slow analysis would), a hub tick every 256 ms with the latest video time."""

    def __init__(self, hub: ct.IdentityHub, t: int = T0) -> None:
        self.h = hub
        self.t = t
        self.out: list[Any] = []
        self.video_t: int | None = None
        self._queue: deque[tuple[int, Any, TimedSample]] = deque()
        self._next_sample = t
        self._phase = 0
        self._lip_i = 0
        self.frames = 0

    def run(
        self,
        seconds: float,
        *,
        hz: int | None = None,
        who: int = 1,
        lips: str = "moving",
        faces: int = 1,
        px: float = 250.0,
        lag_ms: int = 0,
        video: bool = True,
        excluded: str | None = None,
        sharp: float = 120.0,
        bot_hz: int | None = None,
    ) -> list[Any]:
        start = len(self.out)
        for _ in range(int(round(seconds * 1000 / 32))):
            t = self.t
            if hz is not None:
                n = np.arange(512) + self._phase
                frame = (0.3 * np.sin(2 * np.pi * hz * n / 16_000)).astype(np.float32)
            else:
                frame = np.zeros(512, dtype=np.float32)
            self._phase += 512
            self.h.on_audio_frame(PID, "candidate", t, frame, hz is not None)
            if bot_hz is not None:
                n = np.arange(512) + self._phase
                self.h.on_bot_frame(t, (0.3 * np.sin(2 * np.pi * bot_hz * n / 16_000)).astype(np.float32), True)
            if video and t >= self._next_sample:
                self._queue.append((t + lag_ms, *self._sample(t, who, lips, faces, px, excluded, sharp)))
            if t >= self._next_sample:
                self._next_sample += 200
            while self._queue and self._queue[0][0] <= t:
                _, frame_obj, ts = self._queue.popleft()
                self.h.on_visual(ts)
                self.out += self.h.on_face_sample(PID, "candidate", frame_obj, ts.sample, ts.faces_in_view)
                self.video_t = ts.t_ms
            self.frames += 1
            if self.frames % 8 == 0:
                self.out += self.h.tick(t, self.video_t)
            self.t += 32
        return self.out[start:]

    def _sample(self, t: int, who: int, lips: str, faces: int, px: float, excluded: str | None, sharp: float) -> tuple[Any, TimedSample]:
        self._lip_i += 1
        if lips == "moving":
            lip: float | None = 0.14 if self._lip_i % 2 else 0.02
        elif lips == "still":
            lip = 0.02
        else:  # "mask": the landmarker cannot measure the lips
            lip = None
        specs = [face_spec(who=who, sharp=sharp, height_px=px)][:faces] if faces else []
        if faces >= 2:
            specs += [face_spec(cx=0.8, who=90 + k, sharp=sharp, height_px=px * 0.8) for k in range(faces - 1)]
        sample = FaceSample(t, tuple(_face(s, lip if i == 0 else 0.02, s["height_px"]) for i, s in enumerate(specs)), True, 1280, 720)
        return _Frame(_Img(specs), t), TimedSample(sample, faces, excluded)


def starts(outs: list[Any], rule_id: str) -> list[RuleEvent]:
    return [e for e in outs if isinstance(e, RuleEvent) and e.kind in ("start", "complete") and e.episode.rule_id == rule_id]


def ends(outs: list[Any], rule_id: str) -> list[RuleEvent]:
    return [e for e in outs if isinstance(e, RuleEvent) and e.kind == "end" and e.episode.rule_id == rule_id]


def template_cos(h: ct.IdentityHub, voice: np.ndarray) -> float:
    assert h._centroid is not None
    return cos(h._centroid, voice)


def locked_call(*, gallery: bool = True, **hub_kw: Any) -> Call:
    """The candidate speaks 50 s with moving lips in view: the template locks (fast) and the face
    gallery is done (8 crops at 5 s slots)."""
    call = Call(live_hub(**hub_kw))
    call.run(50 if gallery else 26, hz=A_HZ)
    assert call.h.voice_status == "done"
    if gallery:
        assert call.h.face_status == "done"
    return call


# ── W-V1 / W-V2: the RCA replay ──────────────────────────────────────────────────────────────────


def _rca_stream(call: Call) -> None:
    """16 s of the candidate (two answers, lips moving), then a second person speaks 42 s into the
    same microphone while the candidate's face stays in view with still lips (RCA 1.4)."""
    call.run(8, hz=A_HZ)
    call.run(3)
    call.run(8, hz=A_HZ)
    call.run(3)
    call.run(42, hz=B_HZ, lips="still")


def test_rca_replay_the_second_voice_never_enters_the_guarded_template() -> None:
    call = Call(live_hub(enrol="on"))
    _rca_stream(call)
    h = call.h
    assert h.enrol_rejected["lips"] + h.enrol_rejected["episode"] > 0
    assert h.enrol_rejected["lips"] > 0
    # the candidate comes back and speaks: the template locks on the candidate only
    call.run(3)
    call.run(30, hz=A_HZ)
    assert h.voice_status == "done" and h.enrol_mode == "fast"
    assert template_cos(h, VOICES[A_HZ // 10]) > 0.9
    assert template_cos(h, VOICES[B_HZ // 10]) < 0.3


def test_rca_replay_with_guards_off_reproduces_todays_colleague_template() -> None:
    """The same stream through today's enrolment (the after-call hub, or the live hub unguarded):
    the template is the second person's voice, which is the RCA's failure."""
    for h in (plain_hub(), live_hub(enrol="off"), live_hub(enrol="log")):
        call = Call(h)
        _rca_stream(call)
        call.run(3)
        call.run(30, hz=A_HZ)
        assert h.voice_status == "done"
        assert template_cos(h, VOICES[B_HZ // 10]) > template_cos(h, VOICES[A_HZ // 10])


def test_guard_verdicts_are_counted_in_log_mode_beside_todays_enrolment() -> None:
    h = live_hub(enrol="log")
    _rca_stream(Call(h))
    assert h.enrol_rejected["lips"] > 0  # the verdicts are there...
    assert h.tmpl_word(T0 + 100_000) == "off"  # ...but the template is today's


def test_two_faces_are_rejected_as_faces() -> None:
    call = Call(live_hub())
    call.run(20, hz=A_HZ, faces=2)
    assert call.h.enrol_rejected["faces"] > 0 and call.h.enrol_admitted_n == 0 and not call.h._admitted


def test_an_open_face_absent_episode_is_rejected_as_episode() -> None:
    call = Call(live_hub())
    call.h.note_episode("face_absent", T0, True)
    call.run(15, hz=A_HZ)
    assert call.h.enrol_rejected["episode"] > 0 and not call.h._admitted


def test_a_shared_screen_is_rejected_as_share() -> None:
    call = Call(live_hub())
    call.run(15, hz=A_HZ, excluded="share")
    assert call.h.enrol_rejected["share"] > 0 and not call.h._admitted


def test_masked_lips_are_rejected_as_lips() -> None:
    call = Call(live_hub())
    call.run(15, hz=A_HZ, lips="mask")
    assert call.h.enrol_rejected["lips"] > 0 and not call.h._admitted


def test_a_face_that_is_not_the_gallerys_is_rejected_as_face_other() -> None:
    call = Call(live_hub())
    call.run(45, who=1)  # the candidate sits silent in view: the gallery is done
    assert call.h.face_status == "done" and call.h.voice_status == "collecting"
    call.run(15, hz=B_HZ, who=2)  # someone else sits down and speaks
    # the first window can still meet the previous person's (matching) face check within 3 s: the
    # design's guard 4 allows that one; every later window is refused
    assert call.h.enrol_rejected["face_other"] > 0 and len(call.h._admitted) <= 1


def test_fast_lock_at_20_s_net_and_8_windows() -> None:
    call = Call(live_hub())
    call.run(18, hz=A_HZ)
    assert call.h.voice_status == "collecting" and call.h.tmpl_word(call.t) == "collecting"
    call.run(6, hz=A_HZ)
    h = call.h
    assert h.voice_status == "done" and h.enrol_mode == "fast" and h.tmpl_word(call.t) == "locked"
    assert h._admit_net_ms >= 20_000 and h.enrol_admitted_n >= 8
    # net is counted as today: 3 s for the first window, 1.5 s for each later one
    assert h._admit_net_ms == 3000 + 1500 * (h.enrol_admitted_n - 1)


def test_minimum_lock_12_s_after_240_s_and_late_below_that() -> None:
    call = Call(live_hub())
    call.run(14, hz=A_HZ)  # about 13.5 s net: under the fast lock
    assert call.h.voice_status == "collecting"
    call.run(200)
    assert call.h.voice_status == "collecting"  # 240 s not yet passed
    call.run(45)
    assert call.h.voice_status == "done" and call.h.enrol_mode == "min"

    late = Call(live_hub())
    late.run(8, hz=A_HZ)  # about 7.5 s net: under the minimum lock
    late.run(250)
    assert late.h.voice_status == "collecting" and late.h.tmpl_word(late.t) == "late"
    assert late.h.voice_word(late.t) != "mismatch"
    late.run(20, hz=B_HZ, lips="still")  # no voice episode while late
    assert not starts(late.out, "voice_mismatch")


def test_the_split_is_logged_and_never_blocks_the_lock() -> None:
    """Two voices, both passing every guard (the same face, lips moving): the lock still happens and
    the split numbers are reported."""
    call = Call(live_hub())
    for _ in range(4):
        call.run(5, hz=A_HZ)
        call.run(5, hz=D1_HZ)
    h = call.h
    assert h.voice_status == "done"
    assert h.enrol_split is not None
    minor, cos_centres = h.enrol_split
    assert 0.0 <= minor <= 0.5 and -1.0 <= cos_centres <= 1.0


# ── W-S1: settle on video ────────────────────────────────────────────────────────────────────────


def test_video_2_5_s_late_is_waited_for_and_decides_on_the_real_samples() -> None:
    call = Call(live_hub())
    call.run(30, hz=A_HZ, lag_ms=2_500)
    h = call.h
    # at most one window meets the cap because of the 200 ms sample spacing and the tick
    assert h.enrol_rejected["unknown"] <= 1
    assert h.voice_status == "done" and h.enrol_mode == "fast"


def test_video_3_5_s_late_is_capped_unknown_and_never_enrolled() -> None:
    call = Call(live_hub())
    call.run(30, hz=A_HZ, lag_ms=3_500)
    h = call.h
    assert h.enrol_rejected["unknown"] > 0
    assert h.voice_status == "collecting" and not h._admitted


def test_a_window_settled_by_the_cap_is_not_corroboration_but_still_a_check() -> None:
    # today's enrolment (log) so the template locks whatever the video delay
    late = Call(live_hub(enrol="log"))
    late.run(50, hz=A_HZ, lag_ms=3_500)
    assert late.h.voice_status == "done"
    before = late.h.voice_checks
    out = late.run(25, hz=B_HZ, lips="still", lag_ms=3_500)
    assert late.h.voice_checks > before  # the similarity still counts as a check
    assert not starts(out, "voice_mismatch")  # unknown video is no corroboration
    assert late.h.voice_low_unclear >= 1

    on_time = Call(live_hub(enrol="log"))
    on_time.run(50, hz=A_HZ, lag_ms=2_500)
    out = on_time.run(25, hz=B_HZ, lips="still", lag_ms=2_500)
    assert starts(out, "voice_mismatch")  # the same speech with the video in time opens


# ── W-S2: windows that span more than 4.5 s ──────────────────────────────────────────────────────


def test_a_window_stitched_across_a_3_s_pause_is_dropped_and_counted() -> None:
    call = Call(live_hub())
    call.run(2, hz=A_HZ)
    call.run(3)
    call.run(2, hz=A_HZ)
    call.run(2)
    h = call.h
    assert h.voice_span_dropped >= 1 and h.enrol_rejected["span"] >= 1
    assert not h._admitted


def test_the_bot_windower_is_untouched_by_the_live_hub() -> None:
    def bot_run(h: ct.IdentityHub) -> tuple[int, int]:
        call = Call(h)
        call.run(4, bot_hz=BOT_HZ)
        call.run(3)
        call.run(20, bot_hz=BOT_HZ)
        return h._bot_windows, len(h._bot_bank)

    assert bot_run(live_hub()) == bot_run(plain_hub())


def test_after_call_hub_keeps_stitched_windows_as_today() -> None:
    h = plain_hub()
    call = Call(h)
    for _ in range(12):
        call.run(2.5, hz=A_HZ)
        call.run(3)
    assert h.voice_status in ("collecting", "done")
    assert h.voice_span_dropped == 0  # nothing of W-S2 outside the live hub


# ── W-V3: the live voice rule ────────────────────────────────────────────────────────────────────


def open_by_lips(call: Call) -> None:
    """Someone else speaks long enough (25 s, the visible lips still) for the episode to open."""
    assert starts(call.run(25, hz=B_HZ, lips="still"), "voice_mismatch")


def test_a_low_stretch_with_the_visible_lips_still_opens_corroborated() -> None:
    """Design A1 test 8: "a 9 s low stretch with the visible lips still -> opens". Here 12 s of
    someone else's speech (more than 9 s net of low checks, the visible lips never moving) follows
    the candidate's own answer."""
    call = locked_call()
    out = call.run(12, hz=B_HZ, lips="still")
    got = starts(out, "voice_mismatch")
    assert len(got) == 1
    m = got[0].episode.measured
    assert m["corroborated"] == 1 and m["corr"] == "lips"
    assert call.h.voice_word(call.t) == "mismatch"


def test_a_low_stretch_with_still_lips_after_a_pause_opens_corroborated() -> None:
    call = locked_call()
    call.run(5)
    out = call.run(12, hz=B_HZ, lips="still")
    got = starts(out, "voice_mismatch")
    assert len(got) == 1 and got[0].episode.measured["corr"] == "lips"
    assert call.h.voice_drift == 0  # still lips are never "drift"


def test_the_same_stretch_with_one_matched_face_and_moving_lips_is_drift_not_an_episode() -> None:
    call = locked_call()
    out = call.run(12, hz=D1_HZ)
    assert not starts(out, "voice_mismatch")
    assert call.h.voice_drift == 1
    assert call.h.voice_word(call.t) == "ok"


def test_unknown_video_is_unclear_and_never_opens() -> None:
    call = locked_call()
    out = call.run(15, hz=B_HZ, video=False)
    assert not starts(out, "voice_mismatch")
    assert call.h.voice_low_unclear >= 1


def test_two_faces_in_view_corroborate() -> None:
    call = locked_call()
    out = call.run(12, hz=B_HZ, faces=2)
    got = starts(out, "voice_mismatch")
    assert len(got) == 1 and got[0].episode.measured["corr"] == "faces_multiple"


def test_no_face_in_view_corroborates() -> None:
    call = locked_call()
    out = call.run(12, hz=B_HZ, faces=0)
    got = starts(out, "voice_mismatch")
    assert len(got) == 1 and got[0].episode.measured["corr"] == "face_missing"


def test_the_face_swap_shape_opens_through_the_fast_corroborated_path() -> None:
    """Someone else sits down; they say nothing for 12 s (the face episode opens on 3 bad checks),
    then speak 6 s: too little speech for the time-based stretch (9 s), enough for the fast path."""
    call = locked_call()
    out = call.run(12, who=2)
    assert starts(out, "face_mismatch")
    out = call.run(8.5, hz=B_HZ, who=2)
    got = starts(out, "voice_mismatch")
    assert len(got) == 1
    m = got[0].episode.measured
    assert m["fast"] == 1 and m["corr"] == "face_mismatch" and m["corroborated"] == 1


def test_six_s_at_80_percent_ok_closes_the_episode() -> None:
    call = locked_call()
    open_by_lips(call)
    out = call.run(10, hz=A_HZ)
    got = ends(out, "voice_mismatch")
    assert len(got) == 1 and got[0].episode.measured["ended_by"] == "voice_matches"
    assert call.h.voice_word(call.t) == "ok"


def test_vn_counts_low_checks_while_open() -> None:
    call = locked_call()
    open_by_lips(call)
    first = call.h.voice_evidence()
    call.run(6, hz=B_HZ, lips="still")
    assert call.h.voice_evidence() > first


def test_thirty_s_of_silence_reads_unknown_and_does_not_close_the_episode() -> None:
    """W-V3 / SECTION 0.1: after 30 s with no candidate speech ``voice = unknown``; the episode stays
    open in the record."""
    call = locked_call()
    open_by_lips(call)
    out = call.run(31)
    assert not ends(out, "voice_mismatch")
    assert call.h.voice_rule is not None and call.h.voice_rule.open is not None
    assert call.h.voice_word(call.t) == "unknown"


def test_silence_alone_reads_unknown_when_nothing_is_open() -> None:
    call = locked_call()
    call.run(31)
    assert call.h.voice_word(call.t) == "unknown"
    call.run(5, hz=A_HZ)
    assert call.h.voice_word(call.t) == "ok"


# ── W-V4: bounded re-adaptation ──────────────────────────────────────────────────────────────────


def test_a_headset_change_adapts_once_and_then_matches() -> None:
    call = locked_call()
    out = call.run(12, hz=D1_HZ)
    out += call.run(20, hz=D1_HZ)
    h = call.h
    assert not starts(out, "voice_mismatch")
    assert h.voice_adapted == 1 and len(h._templates) == 2
    assert h._match(VOICES[D1_HZ // 10]) > 0.9  # the new headset now matches
    assert h._match(VOICES[A_HZ // 10]) > 0.9  # and the original template is kept


def test_at_most_two_adaptations_per_call() -> None:
    call = locked_call()
    for hz in (D1_HZ, D2_HZ, D3_HZ):
        call.run(14, hz=hz)
        call.run(2)
    h = call.h
    assert h.voice_adapted == 2 and len(h._templates) == 3
    assert h.voice_drift >= 3


def test_no_adaptation_while_an_episode_is_open() -> None:
    call = locked_call()
    call.h.note_episode("faces_multiple", call.t, True)
    call.run(20, hz=D1_HZ)
    assert call.h.voice_adapted == 0


def test_an_impostor_with_still_lips_or_a_second_face_is_never_adapted() -> None:
    for kw in ({"lips": "still"}, {"faces": 2}, {"who": 2}):
        call = locked_call()
        call.run(30, hz=B_HZ, **kw)
        assert call.h.voice_adapted == 0, kw
        assert len(call.h._templates) == 1, kw
        assert call.h._match(VOICES[B_HZ // 10]) < 0.3, kw


def test_adaptation_is_off_unless_guarded_enrolment_is_on() -> None:
    call = locked_call(enrol="log")
    call.run(30, hz=D1_HZ)
    assert call.h.voice_adapted == 0 and call.h.voice_drift >= 1


# ── W-F1: fast face checks ───────────────────────────────────────────────────────────────────────


def test_face_checks_every_3_s_live_and_10_s_after_call() -> None:
    live = Call(live_hub())
    live.run(45, who=1)
    assert live.h.face_status == "done"
    before = live.h.face_checks
    live.run(30, who=1)
    assert 9 <= live.h.face_checks - before <= 11

    plain = Call(plain_hub())
    plain.run(90, who=1)
    assert plain.h.face_status == "done"
    before = plain.h.face_checks
    plain.run(30, who=1)
    assert 2 <= plain.h.face_checks - before <= 4


def test_the_gallery_fills_on_5_s_slots_live() -> None:
    live = Call(live_hub())
    live.run(42, who=1)
    assert live.h.face_status == "done"  # 8 slots of 5 s; today's 10 s slots need 80 s
    plain = Call(plain_hub())
    plain.run(42, who=1)
    assert plain.h.face_status == "collecting"


def test_live_face_episode_opens_on_3_bad_and_closes_on_2_good_checks() -> None:
    call = Call(live_hub())
    call.run(45, who=1)
    out = call.run(14, who=2)
    got = starts(out, "face_mismatch")
    assert len(got) == 1 and got[0].episode.measured["bad_checks"] == 3
    h = call.h
    goods_seen: list[int] = []
    ended_after: int | None = None
    while ended_after is None and call.t < T0 + 120_000:
        out = call.run(0.256, who=1)
        goods_seen = [c.t_ms for c in h.face_tl.checks if c.ok and c.t_ms > got[0].episode.started_ms]
        if ends(out, "face_mismatch"):
            ended_after = len(goods_seen)
    assert ended_after == 2  # not on the first good check: on the second


def test_the_after_call_face_rule_still_ends_on_one_good_check() -> None:
    rule_live = ct.FaceMismatchRule({"sim": 0.3, "bad": 3}, None, lambda: "candidate", ids(), clear=2)
    rule_plain = ct.FaceMismatchRule(thresholds("face_mismatch"), None, lambda: "candidate", ids())

    def kinds(rule: ct.FaceMismatchRule, sims: list[float]) -> list[tuple[str, int]]:
        return [(e.kind, i) for i, s in enumerate(sims) for e in rule.on_check(T0 + i * 3000, s, 200.0, PID, {})]

    sims = [0.1, 0.1, 0.1, 0.1, 0.8, 0.1, 0.8, 0.8]
    assert kinds(rule_live, sims) == [("start", 2), ("end", 7)]  # a good, a bad, then two goods
    assert kinds(rule_plain, sims) == [("start", 3), ("end", 4)]  # 4 bad (today), one good ends
    h = plain_hub()
    assert isinstance(h.face_rule, ct.FaceMismatchRule) and h.face_rule._clear is None


def test_with_the_face_mode_off_the_live_hub_keeps_todays_face_rule() -> None:
    h = live_hub(face="off")
    assert h.face_rule is not None and h.face_rule._clear is None and h._face_slot_ms == ct.FACE_SLOT_MS


# ── honest candidates ────────────────────────────────────────────────────────────────────────────


def test_bad_light_face_gates_fail_and_the_voice_template_still_locks() -> None:
    """A blurred webcam: no crop passes the quality gates, so no face gallery; the lips are still
    measured, so guarded enrolment admits (gallery enrolling) and locks."""
    call = Call(live_hub())
    call.run(30, hz=A_HZ, sharp=5.0)
    h = call.h
    assert h.face_status == "collecting" and h.face_word() == "unknown"
    assert h.voice_status == "done"


def test_a_relative_walking_past_for_a_few_seconds_raises_nothing() -> None:
    call = locked_call()
    out = call.run(6, hz=A_HZ)
    out += call.run(3, hz=A_HZ, faces=2)
    out += call.run(15, hz=A_HZ)
    assert not starts(out, "voice_mismatch") and not starts(out, "face_mismatch")
    assert call.h.voice_word(call.t) == "ok" and call.h.voice_low_unclear == 0


def test_a_relative_walking_past_during_enrolment_only_costs_a_few_windows() -> None:
    call = Call(live_hub())
    call.run(8, hz=A_HZ)
    call.run(3, hz=A_HZ, faces=2)
    call.run(18, hz=A_HZ)
    assert call.h.enrol_rejected["faces"] > 0 and call.h.voice_status == "done"


def test_a_noisy_room_raises_nothing() -> None:
    call = locked_call()
    out: list[Any] = []
    for _ in range(6):
        out += call.run(3, hz=A_NOISY_HZ)
        out += call.run(1.5, hz=NOISE_HZ)
    assert not starts(out, "voice_mismatch")


def test_a_brief_read_then_ordinary_answers_still_lock() -> None:
    """The candidate reads the opening passage for only 5 s, then answers normally (O8: the
    template locks from ordinary answers)."""
    call = Call(live_hub())
    call.run(5, hz=A_HZ)
    call.run(4)
    for _ in range(3):
        call.run(10, hz=A_HZ)
        call.run(3)
    assert call.h.voice_status == "done" and call.h.enrol_mode == "fast"


def test_lexys_echo_in_the_candidates_microphone_does_not_enrol() -> None:
    call = Call(live_hub())
    call.run(15, hz=BOT_HZ, lips="still", bot_hz=BOT_HZ)
    assert call.h.enrol_rejected["echo"] > 0 and not call.h._admitted


# ── W-N1: the numbers ────────────────────────────────────────────────────────────────────────────


def test_stats_after_a_whole_call_pass_the_apis_strict_schema() -> None:
    from test_identity_a1_contracts import api_stats_error

    from r1_watch.pipeline import bounded_identity_stats

    call = locked_call()
    open_by_lips(call)
    call.run(10, hz=A_HZ)
    call.run(14, hz=D1_HZ)
    stats = bounded_identity_stats(call.h.stats(call.t))
    assert api_stats_error(stats) is None, stats
    assert stats["enrol_mode"] == "fast" and stats["voice_engine"] == "ecapa"
    assert stats["ep_voice_n"] == 1 and stats["voice_drift"] >= 1
    # offsets in whole seconds from the start, never wall times
    assert 0 <= stats["voice_enrol_started_at"] <= stats["voice_enrol_done_at"] < 100  # type: ignore[operator]
    for key, value in stats.items():
        if isinstance(value, float):
            assert value == pytest.approx(round(value, 2)), key
    text = repr(stats)
    assert "array" not in text and "e-" not in text


# ── follow-up: the fixes (rollback, sliding stretch, silence) ────────────────────────────────────


def _until_start(call: Call, rule_id: str, limit_s: float, **kw: Any) -> float | None:
    """Run in ticks until ``rule_id`` starts; the seconds it took, or None within ``limit_s``."""
    t0 = call.t
    while call.t - t0 < limit_s * 1000:
        if starts(call.run(0.256, **kw), rule_id):
            return (call.t - t0) / 1000
    return None


@pytest.mark.parametrize("pause_s", [0, 5])
def test_a_second_voice_with_still_lips_opens_within_about_9_s(pause_s: int) -> None:
    call = locked_call()
    if pause_s:
        call.run(pause_s)
    took = _until_start(call, "voice_mismatch", 20, hz=B_HZ, lips="still")
    assert took is not None and took <= 11.5, took
    assert call.h.voice_drift == 0 and call.h.voice_low_unclear == 0


def test_a_stretch_straddling_two_speakers_never_counts_as_drift_and_never_adapts() -> None:
    call = locked_call()
    for _ in range(3):
        call.run(6, hz=A_HZ)
        call.run(4, hz=B_HZ, lips="still")
    h = call.h
    assert h.voice_drift == 0 and h.voice_adapted == 0 and len(h._templates) == 1
    assert h._match(VOICES[B_HZ // 10]) < 0.3


def test_drift_is_counted_once_per_non_overlapping_stretch() -> None:
    call = locked_call(enrol="log")  # no adaptation: the drift goes on for the whole run
    call.run(45, hz=D1_HZ)
    # about 44 s net of drifted speech: at most one count per 9 s stretch, never once per check
    assert 3 <= call.h.voice_drift <= 5, call.h.voice_drift
    assert call.h.voice_low_unclear == 0


def test_unclear_is_counted_once_per_non_overlapping_stretch() -> None:
    call = locked_call()
    call.run(45, hz=B_HZ, video=False)
    assert 3 <= call.h.voice_low_unclear <= 5, call.h.voice_low_unclear
    assert call.h.voice_drift == 0


@pytest.mark.parametrize("hz", [A_HZ, D1_HZ])
def test_an_honest_candidate_who_pauses_and_resumes_with_moving_lips_never_opens(hz: int) -> None:
    call = locked_call()
    out: list[Any] = []
    for gap in (2, 5, 9, 3, 12):
        out += call.run(7, hz=hz)
        out += call.run(gap)
    assert not starts(out, "voice_mismatch")
    if hz == A_HZ:
        assert call.h.voice_drift == 0 and call.h.voice_low_unclear == 0


def test_silence_reads_unknown_while_open_and_mismatch_again_when_the_voice_resumes() -> None:
    call = locked_call()
    open_by_lips(call)
    call.run(31)
    assert call.h.voice_word(call.t) == "unknown" and call.h.voice_rule.open is not None  # type: ignore[union-attr]
    call.run(4, hz=B_HZ, lips="still")
    assert call.h.voice_word(call.t) == "mismatch"


# ── follow-up: the rollback (a re-bind without the identity block) ──────────────────────────────


def test_rollback_ends_an_open_voice_episode_as_superseded() -> None:
    call = locked_call()
    open_by_lips(call)
    out = call.h.stop_live(call.t)
    got = ends(out, "voice_mismatch")
    assert len(got) == 1 and got[0].episode.measured["ended_by"] == "superseded"
    assert call.h.live is False and call.h.voice_rule is not None and call.h.voice_rule.open is None
    assert not isinstance(call.h.voice_rule, ct.LiveVoiceRule)


def test_rollback_ends_an_open_face_episode_as_superseded_and_today_closes_on_one_good() -> None:
    call = locked_call()
    assert starts(call.run(14, who=2), "face_mismatch")
    got = ends(call.h.stop_live(call.t), "face_mismatch")
    assert len(got) == 1 and got[0].episode.measured["ended_by"] == "superseded"
    assert call.h.face_rule is not None and call.h.face_rule._clear is None


def test_after_rollback_face_checks_return_to_the_10_s_slot() -> None:
    call = locked_call()
    call.h.stop_live(call.t)
    before = call.h.face_checks
    call.run(30, who=1)
    assert 2 <= call.h.face_checks - before <= 4


def test_after_rollback_the_locked_template_stays_and_adapted_ones_go() -> None:
    call = locked_call()
    call.run(32, hz=D1_HZ)
    assert call.h.voice_adapted == 1 and call.h._match(VOICES[D1_HZ // 10]) > 0.9
    call.h.stop_live(call.t)
    h = call.h
    assert h.voice_status == "done"
    assert h._match(VOICES[A_HZ // 10]) > 0.9
    assert h._match(VOICES[D1_HZ // 10]) < 0.3


def test_after_rollback_no_live_rule_judges_and_nothing_is_dropped_for_span() -> None:
    call = locked_call()
    call.h.stop_live(call.t)
    dropped = call.h.voice_span_dropped
    out = call.run(2, hz=A_HZ)
    out += call.run(3)
    out += call.run(2, hz=A_HZ)
    out += call.run(30, hz=B_HZ, lips="still")
    assert call.h.voice_span_dropped == dropped
    assert all(e.episode.measured.get("live") != 1 for e in out if isinstance(e, RuleEvent))


def test_rollback_during_collecting_hands_over_the_candidates_windows_only() -> None:
    call = Call(live_hub())
    call.run(10, hz=A_HZ)
    call.run(12, hz=B_HZ, lips="still")  # refused by the guards
    h = call.h
    assert h.voice_status == "collecting" and h._admitted and h.enrol_rejected["lips"] > 0
    handed = len(h._admitted)
    h.stop_live(call.t)
    assert len(h._enrol) == handed
    assert all(cos(e, VOICES[A_HZ // 10]) > 0.9 for _, e in h._enrol)
    call.run(45, hz=A_HZ)
    assert h.voice_status == "done"
    assert template_cos(h, VOICES[A_HZ // 10]) > 0.9 and template_cos(h, VOICES[B_HZ // 10]) < 0.3


def test_rollback_of_a_hub_that_is_not_live_does_nothing() -> None:
    h = plain_hub()
    assert h.stop_live(T0) == [] and h.live is False


# ── the clear limit and the in-between (owner call 2026-12-28) ───────────────────────────────────
#
# The candidate moved away from the light their gallery was made in: 30 s medians 0.63-0.83, then
# 0.28-0.34 to the end of the call. One limit (0.30) opened and closed the episode over and over, and
# she thanked them for "sorting" it each time. The swap of 18 December had an episode median of 0.21
# and a return at 0.707.

DIM_CALL = [0.32, 0.30, 0.28, 0.29, 0.27, 0.326, 0.325, 0.28, 0.29, 0.28, 0.341, 0.321, 0.30, 0.32, 0.27, 0.29, 0.28, 0.32, 0.30, 0.32]
SWAP_CALL = [0.71, 0.68, 0.24, 0.19, 0.22, 0.21, 0.31, 0.17, 0.21, 0.26, 0.20, 0.707, 0.69]
LIKE = 100  # ``who`` 100 + n: a face that scores n / 100 against the candidate's gallery


class KnownFaces(FakeFaceEmbedder):
    def embed(self, aligned: np.ndarray) -> np.ndarray:
        who = int(aligned[0, 0, 0])
        if who <= LIKE:
            return super().embed(aligned)
        own = super().embed(np.full_like(aligned, 1))
        other = super().embed(np.full_like(aligned, 2))
        other = other - float(np.dot(other, own)) * own
        share = (who - LIKE) / 100
        return (share * own + math.sqrt(1 - share * share) * other / np.linalg.norm(other)).astype(np.float32)


def face_series(h: ct.IdentityHub, sims: list[float], t: int = T0, step_ms: int = 3000) -> tuple[list[str], list[Any]]:
    """Checks with these scores through the hub's face rule: (the words, the events)."""
    own, other = np.eye(512, dtype=np.float32)[:2]
    if h.face_status != "done":
        h.face_status, h._gallery = "done", [own]
    words, events = [], []
    for i, sim in enumerate(sims):
        events += h._face_embedding(PID, t + i * step_ms, sim * own + math.sqrt(1 - sim * sim) * other, 200.0)
        words.append(h.face_word())
    return words, events


def test_the_dim_call_is_one_episode_that_goes_quiet_and_is_never_sorted() -> None:
    h = live_hub()
    words, events = face_series(h, DIM_CALL)
    assert [e.kind for e in events] == ["start"]
    # bad from the third check under 0.30, unknown from two in a row at 0.30 or more, never bad again
    assert words[4] == "mismatch" and words[5] == "mismatch" and set(words[6:]) == {"unknown"}
    assert h.face_eps == 1
    got = ends(h.finish(T0 + 60_000), "face_mismatch")
    assert len(got) == 1 and got[0].episode.measured["ended_by"] == "call_end"  # the flag stays to the end


def test_the_real_swap_is_bad_until_the_candidate_is_really_back() -> None:
    words, events = face_series(live_hub(), SWAP_CALL)
    assert [e.kind for e in events] == ["start", "end"]
    assert set(words[4:12]) == {"mismatch"} and words[12] != "mismatch"
    assert events[1].episode.measured["ended_by"] == "face_matches"


def test_from_the_in_between_only_three_clearly_bad_checks_in_a_row_are_bad_again() -> None:
    h = live_hub()
    words, _ = face_series(h, [0.1, 0.1, 0.1, 0.32, 0.32, 0.26, 0.27, 0.26, 0.28, 0.1, 0.1, 0.26, 0.1, 0.1, 0.1, 0.1])
    assert words[2:5] == ["mismatch", "mismatch", "unknown"]
    assert set(words[5:14]) == {"unknown"}
    assert words[14:] == ["mismatch", "mismatch"]
    assert h.face_eps == 1  # the same episode


def test_the_end_needs_two_clear_checks_in_a_row() -> None:
    h = live_hub()
    words, events = face_series(h, [0.1, 0.1, 0.1, 0.46, 0.44, 0.46, 0.46])
    assert [(e.kind) for e in events] == ["start", "end"]
    assert words[5] == "unknown" and events[1].episode.ended_ms == T0 + 6 * 3000


def test_a_higher_face_limit_of_the_bind_is_never_undercut() -> None:
    _, events = face_series(live_hub(face_sim=0.6), [0.1, 0.1, 0.1, 0.5, 0.5, 0.5, 0.6, 0.6])
    assert [e.kind for e in events] == ["start", "end"]
    assert events[1].episode.measured["match_sim"] == pytest.approx(0.6, abs=0.001)


def test_the_rebuilt_and_the_after_call_rules_keep_the_one_limit() -> None:
    for stop in (None, "stop_live", "force_today"):
        h = live_hub() if stop else plain_hub()
        if stop:
            getattr(h, stop)(T0)
        _, events = face_series(h, [0.1, 0.1, 0.1, 0.1, 0.32, 0.1])
        assert [e.kind for e in events] == ["start", "end"], stop  # one check at the limit ends it


def dim_locked_call(**hub_kw: Any) -> Call:
    """A locked call whose face then scores 0.1 (bad) and settles at 0.35: in between."""
    call = Call(live_hub(**hub_kw))
    call.h._face = KnownFaces()
    call.run(50, hz=A_HZ)
    call.run(15, who=LIKE + 10)
    assert call.h.face_word() == "mismatch"
    call.run(12, who=LIKE + 35)
    assert call.h.face_word() == "unknown" and call.h.face_rule is not None and call.h.face_rule.open is not None
    return call


def test_a_headset_change_in_between_is_drift_and_adapts_not_an_accusation() -> None:
    call = dim_locked_call()
    out = call.run(32, hz=D1_HZ, who=LIKE + 35)
    assert not starts(out, "voice_mismatch")
    assert call.h.voice_adapted == 1


def test_a_second_voice_with_a_really_bad_face_is_still_the_fast_path() -> None:
    call = dim_locked_call()
    call.run(15, who=LIKE + 10)
    assert call.h.face_word() == "mismatch"
    out = call.run(12, hz=B_HZ, who=LIKE + 10)
    got = starts(out, "voice_mismatch")
    assert len(got) == 1 and got[0].episode.measured["corr"] == "face_mismatch"
    assert got[0].episode.measured["other_modality"] == "differs"


def test_the_voice_template_still_enrols_in_between() -> None:
    call = Call(live_hub())
    call.h._face = KnownFaces()
    call.run(45)  # the gallery only: nobody has spoken yet
    call.run(15, who=LIKE + 10)
    call.run(12, who=LIKE + 35)
    before = call.h.enrol_rejected["episode"]
    call.run(26, hz=A_HZ, who=LIKE + 35)
    assert call.h.enrol_rejected["episode"] == before
    assert call.h.voice_status == "done"


def test_the_voice_template_never_enrols_while_the_face_is_really_bad() -> None:
    call = Call(live_hub())
    call.h._face = KnownFaces()
    call.run(45)
    call.run(15, who=LIKE + 10)
    call.run(26, hz=A_HZ, who=LIKE + 10)
    assert call.h.voice_status == "collecting" and not call.h._admitted
