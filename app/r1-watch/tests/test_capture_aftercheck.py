"""Temporary capture (caps, deletion, sweeper) and the after-check maths on synthetic timelines."""

from __future__ import annotations

import os
from pathlib import Path

from r1_watch import aftercheck as ac
from r1_watch.capture import MAX_AGE_S, CaptureStore, folder_name
from r1_watch.observations import Face, FaceSample
from r1_watch.rules import TimedSample
from r1_watch.testing import fake_is_key, fake_video_payload
from r1_watch.vad import VoicedRun

BOOKING = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
T0 = 1_765_000_000_000


class Clock:
    def __init__(self) -> None:
        self.now = 1_800_000_000.0

    def __call__(self) -> float:
        return self.now


def store(tmp_path: Path, **kw: object) -> tuple[CaptureStore, Clock]:
    clock = Clock()
    args: dict[str, object] = {"min_free_bytes": 0, "wall": clock}
    args.update(kw)
    return CaptureStore(str(tmp_path / "cap"), **args), clock  # type: ignore[arg-type]


KEY = fake_video_payload(key=True)
DELTA = fake_video_payload(key=False)


def test_a_stream_starts_at_a_key_frame_and_resumes_at_one_after_a_gap(tmp_path: Path) -> None:
    s, _ = store(tmp_path)
    cap = s.open(BOOKING, is_key=fake_is_key)
    assert cap is not None
    cap.write(101, "webcam", T0, DELTA)  # before any key frame: dropped
    cap.write(101, "webcam", T0 + 33, KEY)
    cap.write(101, "webcam", T0 + 66, DELTA)
    cap.gap(101, "webcam")
    cap.write(101, "webcam", T0 + 99, DELTA)  # after a gap: dropped until the next key frame
    cap.write(101, "webcam", T0 + 132, KEY)
    cap.write(101, "screenshare", T0 + 140, KEY)
    cap.close()
    folder = tmp_path / "cap" / folder_name(BOOKING)
    assert (folder / "p101-webcam.h264").read_bytes() == KEY + DELTA + KEY
    assert len((folder / "p101-webcam.idx").read_bytes()) == 3 * 20
    assert (folder / "p101-screenshare.h264").read_bytes() == KEY


def test_per_call_and_total_caps_stop_the_capture(tmp_path: Path) -> None:
    s, _ = store(tmp_path, per_call_bytes=3 * (len(KEY) + 20))
    cap = s.open(BOOKING, is_key=fake_is_key)
    assert cap is not None
    for i in range(10):
        cap.write(101, "webcam", T0 + i, KEY)
    assert cap.capped and cap.packets == 3
    s2, _ = store(tmp_path / "b", total_bytes=2 * (len(KEY) + 20))
    a = s2.open(BOOKING, is_key=fake_is_key)
    b = s2.open("1b2c3d4e-5f60-4b7c-8d9e-0f1a2b3c4d5e", is_key=fake_is_key)
    assert a is not None and b is not None
    a.write(101, "webcam", T0, KEY)
    b.write(102, "webcam", T0, KEY)
    b.write(102, "webcam", T0 + 1, KEY)
    assert b.capped and s2.used_bytes <= 2 * (len(KEY) + 20) + 200


def test_free_disk_floor_stops_the_capture(tmp_path: Path) -> None:
    s, _ = store(tmp_path, min_free_bytes=10_000, free_bytes=lambda p: 10_010)
    cap = s.open(BOOKING, is_key=fake_is_key)
    assert cap is not None
    cap.write(101, "webcam", T0, KEY)
    assert cap.capped and cap.packets == 0


def test_delete_is_idempotent_and_stops_further_writes(tmp_path: Path) -> None:
    s, _ = store(tmp_path)
    cap = s.open(BOOKING, is_key=fake_is_key)
    assert cap is not None
    cap.write(101, "webcam", T0, KEY)
    assert s.delete(BOOKING) is True
    assert not (tmp_path / "cap" / folder_name(BOOKING)).exists()
    cap.write(101, "webcam", T0 + 1, KEY)
    assert not (tmp_path / "cap" / folder_name(BOOKING)).exists()
    assert s.delete(BOOKING) is False


def test_sweeper_deletes_captures_older_than_24_h_and_stray_files(tmp_path: Path) -> None:
    s, clock = store(tmp_path)
    old = s.open(BOOKING, is_key=fake_is_key)
    assert old is not None
    old.write(101, "webcam", T0, KEY)
    old.close()
    (tmp_path / "cap" / "stray.bin").write_bytes(b"x")
    clock.now += 3600
    young = s.open("1b2c3d4e-5f60-4b7c-8d9e-0f1a2b3c4d5e", is_key=fake_is_key)
    assert young is not None and young.close() is None
    # M9: the first call ended an hour ago and the API never asked about it: it no longer holds
    assert s.undecided() == 1
    clock.now += MAX_AGE_S - 1800  # the first is now older than 24 h, the second is not
    assert s.sweep() == 2
    left = sorted(os.listdir(tmp_path / "cap"))
    assert left == [folder_name("1b2c3d4e-5f60-4b7c-8d9e-0f1a2b3c4d5e")]
    clock.now += 4 * 3600
    assert s.undecided() == 0  # past the hold time: the idle exit is no longer held


def test_a_store_restarted_on_the_same_disk_measures_what_is_there(tmp_path: Path) -> None:
    s, _ = store(tmp_path)
    cap = s.open(BOOKING, is_key=fake_is_key)
    assert cap is not None
    cap.write(101, "webcam", T0, KEY)
    cap.close()
    s2, _ = store(tmp_path)
    assert s2.used_bytes >= len(KEY)


# ── after-check maths ───────────────────────────────────────────────────────


def ts(t: int, yaw: float | None = 0.0, faces: int = 1, full: bool = True) -> TimedSample:
    f = Face(cx=0.5, cy=0.5, w=0.2, h=0.3, conf=0.9, height_px=200, yaw=yaw, pitch=0.0)
    return TimedSample(FaceSample(t, (f,) * max(1, faces) if faces else (), full, 1280, 720), faces)


def pose(yaws: list[float], start: int = T0, step: int = 500, faces: int = 1) -> list[TimedSample]:
    return [ts(start + i * step, y, faces) for i, y in enumerate(yaws)]


def test_line_end_comes_from_the_bots_own_runs_or_an_estimate() -> None:
    runs = [VoicedRun(T0 + 100, T0 + 3_000), VoicedRun(T0 + 3_800, T0 + 8_200), VoicedRun(T0 + 12_000, T0 + 13_000)]
    assert ac.line_end(T0, runs) == (T0 + 8_200, True)
    assert ac.line_end(T0, []) == (T0 + ac.LINE_ESTIMATE_MS, False)


def test_liveness_done_needs_turn_and_return_one_face_and_voice() -> None:
    voice = [VoicedRun(T0 + 9_500, T0 + 13_000)]
    turn = pose([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5, 15, 25, 28, 20, 8, 2, 0, 0])
    assert ac.liveness(turn, voice, T0, T0 + 9_000) == "done"
    no_return = pose([0] * 19 + [5, 15, 25, 28, 28, 28, 28, 28, 28])
    assert ac.liveness(no_return, voice, T0, T0 + 9_000) == "not_done"
    small = pose([0] * 19 + [5, 10, 12, 10, 5, 0, 0])
    assert ac.liveness(small, voice, T0, T0 + 9_000) == "not_done"
    assert ac.liveness(turn, [], T0, T0 + 9_000) == "not_done"  # no voice
    two_faces = pose([0] * 19 + [5, 15, 25, 28, 20, 8, 2, 0], faces=2)
    assert ac.liveness(two_faces, voice, T0, T0 + 9_000) == "not_done"
    assert ac.liveness(pose([0, 30, 0]), voice, T0, T0 + 9_000) == "unknown"  # too few samples
    assert ac.liveness([], voice, T0, T0 + 9_000) == "unknown"


def test_face_back_and_one_face_after_checks() -> None:
    gone = [ts(T0 + i * 500, None, 0) for i in range(10)]
    back = gone + [ts(T0 + 5_000 + i * 500) for i in range(5)]
    assert ac._face_back(back, T0, T0 + 20_000) == "resolved"
    assert ac._face_back(gone, T0, T0 + 20_000) == "persisted"
    assert ac._face_back([], T0, T0 + 20_000) == "unknown"
    two = [ts(T0 + i * 500, 0.0, 2) for i in range(10)]
    one = [ts(T0 + 5_000 + i * 500, 0.0, 1) for i in range(25)]
    count = lambda s: s.faces_in_view  # noqa: E731
    assert ac._one_face_for(two + one, T0, T0 + 60_000, count) == "resolved"
    assert ac._one_face_for(two, T0, T0 + 60_000, count) == "persisted"


def test_after_checks_wait_for_the_flag8_and_the_due_time() -> None:
    checks = ac.AfterChecks()
    checks.track("det-1", "face_absent", 101, T0)
    from r1_watch.contracts import SpokenIntervention

    checks.spoken((SpokenIntervention("abcdef01", "face_absent", T0 + 10_000),))
    assert checks.waiting == 0  # no flag8 yet: nothing to match
    checks.ack("det-1", "abcdef01")
    checks.spoken((SpokenIntervention("abcdef01", "face_absent", T0 + 10_000),))
    checks.spoken((SpokenIntervention("abcdef01", "face_absent", T0 + 10_000),))
    assert checks.waiting == 1

    view = ac.CallView(
        samples=lambda pid: [ts(T0 + 12_000 + i * 500) for i in range(6)],
        runs=lambda pid: [],
        answers=lambda pid: [],
        interviewer_runs=lambda: [],
        others_runs=lambda pid: [],
        baseline=lambda pid: None,  # type: ignore[arg-type,return-value]
        identity_checks=lambda m, pid, a, b: [],
        candidate_id=lambda: 101,
        thresholds=lambda rule: None,
    )
    assert checks.due(T0 + 20_000, view) == []
    out = checks.due(ac.due_at("face_absent", T0 + 10_000), view)
    assert [(r.flag8, r.after_check, r.liveness_response) for r in out] == [("abcdef01", "resolved", None)]
    assert checks.due(T0 + 10**9, view, final=True) == []  # judged once
