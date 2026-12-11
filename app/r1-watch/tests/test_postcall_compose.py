"""Post-call pass and compose job on SMALL SYNTHETIC media made with PyAV in the tests.

The face engine here is ``BlobFaceAnalyser`` (white rectangle = frontal face, yellow = turned) over
REAL decoded pixels, the voice detector the energy one; the real MediaPipe + Silero run is in
``test_engines_heavy.py``. Downloads and uploads go through real HTTP to local fakes of the stored
files, Recall's parts and R2's multipart part URLs (loopback only).
"""

from __future__ import annotations

import asyncio
import hashlib
import os
from pathlib import Path
from typing import Any

import aiohttp
import numpy as np
import pytest
from aiohttp import web
from fake_api import start
from media_helpers import WHITE, YELLOW, BlobFaceAnalyser, annexb_units, bursts, make_mp4, make_ogg, picture, silence, tone
from test_server_e2e import AUTH, BOOKING, World, run

from r1_watch.capture import CaptureStore
from r1_watch.contracts import iso_ms
from r1_watch.postcall import JobDeps, analyse, parse_postcall
from r1_watch.testing import FakeStillEncoder, fake_vad

pytestmark = pytest.mark.media

T0 = 1_800_000_000_000
JOB = "5a5a5a5a-1111-4222-8333-444444444444"
JOB2 = "5a5a5a5a-1111-4222-8333-444444444445"


def req(**over: Any) -> Any:
    body = {
        "job_id": JOB,
        "booking_id": BOOKING,
        "session_id": None,
        "round_id": None,
        "recording_started_at": iso_ms(T0),
        "video_url": "https://x/v",
        "audio_url": "https://x/a",
        "rules": {},
        "candidate_only_inputs": None,
        "audio_started_at_ms": T0,
    }
    body.update(over)
    return parse_postcall(body)


def deps(tmp: Path, **over: Any) -> JobDeps:
    return JobDeps(
        vad=fake_vad(), make_face_analyser=BlobFaceAnalyser, still_encoder=FakeStillEncoder(), work_root=str(tmp / "jobs"), **over
    )


def face(t: float) -> np.ndarray:
    return picture(320, 180, [(0.5, 0.45, 0.4, WHITE)])


def call_picture(t: float) -> np.ndarray:
    """0-3 s camera off (dark card), 3-10 face, 10-16 no face, 16-20 face, 20-34 face turned,
    34-36 face, 36-40 two faces."""
    if t < 3:
        return picture(320, 180, [], bg=(8, 8, 10))
    if 10 <= t < 16:
        return picture(320, 180, [])
    if 20 <= t < 34:
        return picture(320, 180, [(0.5, 0.45, 0.4, YELLOW)])
    if t >= 36:
        return picture(320, 180, [(0.3, 0.45, 0.4, WHITE), (0.75, 0.45, 0.35, WHITE)])
    return face(t)


def write_call(tmp: Path) -> tuple[str, str]:
    video, audio = str(tmp / "v.mp4"), str(tmp / "a.ogg")
    make_mp4(video, 40, call_picture, audio=tone(40, amp=0.02))
    # left = the candidate side: speaks 20-34 s; right = the interviewer: speaks 0-2 s
    make_ogg(audio, bursts([(20, False), (14, True), (6, False)]), bursts([(2, True), (38, False)], freq=330))
    return video, audio


def test_postcall_runs_the_live_rules_at_five_frames_a_second(tmp_path: Path) -> None:
    video, audio = write_call(tmp_path)
    result = analyse(req(), deps(tmp_path), video_path=video, audio_path=audio, part_paths={}, reader=None, cancel=None)
    got = {f.episode.rule_id: f.episode for f in result.findings}
    assert set(got) == {"face_absent", "faces_multiple", "head_turned_while_speaking"}, [f.episode.rule_id for f in result.findings]
    absent = got["face_absent"]
    assert abs(absent.started_ms - (T0 + 10_000)) <= 250 and abs(absent.ended_ms - (T0 + 16_000)) <= 250  # dark card 0-3 s is camera off
    assert abs(got["faces_multiple"].started_ms - (T0 + 36_000)) <= 250
    head = got["head_turned_while_speaking"]
    assert T0 + 19_000 <= head.started_ms <= T0 + 21_000 and head.measured["turned_ratio"] > 0.9
    for f in result.findings:
        assert f.episode.measured["pass_fps"] == 5 and f.episode.measured["source"] == "file"
        assert f.episode.measured["share_known"] is False
    assert result.coverage.dark_frames >= 10 and result.coverage.frames_decoded == 400
    assert 34 <= result.coverage.video_ms // 1000 <= 37 and result.coverage.audio_ms == 40_000
    assert result.participant_id is None and result.source_word == "file"
    assert {d for d, _n, _j in result.stills} == {got["face_absent"].detection_id, got["faces_multiple"].detection_id, head.detection_id}
    assert all(1 <= n <= 3 for _d, n, _j in result.stills)


def test_offsets_are_measured_from_the_live_energy_the_capture_kept(tmp_path: Path) -> None:
    """The file really starts 1.234 s after ``recording_started_at``; the OGG 2.5 s after the file,
    i.e. 0.734 s after the ``audio_started_at_ms`` the API sent (T0 + 3 s): R20's
    ``offset_audio_ms`` is added to that nominal start."""
    rng = np.random.default_rng(7)
    pattern = [(float(rng.uniform(0.3, 2.0)), bool(i % 2 == 0)) for i in range(80)]
    voice = bursts(pattern, amp=0.25)[: 48_000 * 90]
    make_mp4(str(tmp_path / "v.mp4"), 90, face, fps=2, size=(64, 36), audio=voice)
    make_ogg(str(tmp_path / "a.ogg"), np.concatenate([silence(0), voice[int(2.5 * 48_000) :]]), silence(87.5))
    store = CaptureStore(str(tmp_path / "cap"), min_free_bytes=0)
    cap = store.open(BOOKING)
    true_start = T0 + 1234
    pcm16 = (voice[::3] * 32767).astype("<i2")  # 48 kHz -> 16 kHz
    for i in range(0, len(pcm16), 320):
        cap.energy("p101", true_start + i * 1000 // 16_000, pcm16[i : i + 320].tobytes())
    cap.role(101, "candidate", true_start)
    cap.mark(true_start)
    cap.mark(true_start + 90_000)
    cap.close()
    reader = store.acquire(BOOKING)
    try:
        result = analyse(
            req(audio_started_at_ms=T0 + 3_000),
            deps(tmp_path),
            video_path=str(tmp_path / "v.mp4"),
            audio_path=str(tmp_path / "a.ogg"),
            part_paths={},
            reader=reader,
            cancel=None,
        )
    finally:
        store.release(BOOKING)
    assert result.offset_file.confidence == "good" and abs(result.offset_file.offset_ms - 1234) <= 40, result.offset_file
    assert result.offset_audio.confidence == "good" and abs(result.offset_audio.offset_ms - 734) <= 40, result.offset_audio
    assert result.participant_id == 101  # known from the capture's map rows


def _capture(store: CaptureStore, *, share: tuple[float, float] | None = None, seconds: float = 20) -> None:
    cap = store.open(BOOKING)
    cap.role(101, "candidate", T0)
    cap.role(202, "other", T0)
    for t, unit in annexb_units(seconds, lambda t: picture(320, 240, [(0.5, 0.5, 0.5, WHITE)], bg=(0, 90, 0)), t0_ms=T0):
        cap.mark(t)
        cap.write(101, "webcam", t, unit)
    for t, unit in annexb_units(
        seconds, lambda t: picture(320, 240, [(0.3, 0.5, 0.4, WHITE), (0.7, 0.5, 0.4, WHITE)], bg=(200, 0, 0)), t0_ms=T0
    ):
        cap.write(202, "webcam", t, unit)
    if share is not None:
        a, b = share
        for t, unit in annexb_units(
            b - a, lambda t: picture(320, 180, [], bg=(0, 0, 200)), fps=5, size=(320, 180), t0_ms=T0 + int(a * 1000)
        ):
            cap.write(101, "screenshare", t, unit)
    cap.close()


def test_candidate_only_capture_never_counts_another_persons_face(tmp_path: Path) -> None:
    # the stored mixed file shows the candidate's tile AND another person's: two faces all along
    make_mp4(str(tmp_path / "v.mp4"), 20, lambda t: picture(320, 180, [(0.3, 0.45, 0.4, WHITE), (0.75, 0.45, 0.4, WHITE)]))
    store = CaptureStore(str(tmp_path / "cap"), min_free_bytes=0)
    _capture(store)
    video = str(tmp_path / "v.mp4")
    # control: the mixed file alone counts the second face
    plain = analyse(req(audio_url=None), deps(tmp_path), video_path=video, audio_path=None, part_paths={}, reader=None, cancel=None)
    assert [f.episode.rule_id for f in plain.findings] == ["faces_multiple"]
    reader = store.acquire(BOOKING)
    try:
        only = analyse(
            req(audio_url=None, candidate_only_inputs={"capture": True, "parts": []}),
            deps(tmp_path),
            video_path=video,
            audio_path=None,
            part_paths={},
            reader=reader,
            cancel=None,
        )
    finally:
        store.release(BOOKING)
    assert only.source_word == "capture" and only.findings == [] and only.participant_id == 101
    assert only.coverage.frames_analysed >= 90
    # asked for candidate-only inputs that are not here: the video rules do not run at all
    gone = analyse(
        req(audio_url=None, candidate_only_inputs={"capture": True, "parts": []}),
        deps(tmp_path),
        video_path=video,
        audio_path=None,
        part_paths={},
        reader=None,
        cancel=None,
    )
    assert gone.findings == [] and gone.coverage.frames_analysed == 0 and gone.source_word == "none"


def test_share_time_from_the_capture_is_not_read_as_a_missing_face(tmp_path: Path) -> None:
    # 5-15 s the candidate shares: the stored file shows the share (a mid-tone page, no face).
    # (A uniformly DARK share would read as a camera-off card: no face_absent either way.)
    make_mp4(str(tmp_path / "v.mp4"), 20, lambda t: picture(320, 180, [], bg=(150, 170, 200)) if 5 <= t < 15 else face(t))
    plain = analyse(
        req(audio_url=None), deps(tmp_path), video_path=str(tmp_path / "v.mp4"), audio_path=None, part_paths={}, reader=None, cancel=None
    )
    assert [f.episode.rule_id for f in plain.findings] == ["face_absent"]
    store = CaptureStore(str(tmp_path / "cap"), min_free_bytes=0)
    _capture(store, share=(5, 15))
    reader = store.acquire(BOOKING)
    try:
        known = analyse(
            req(audio_url=None),
            deps(tmp_path),
            video_path=str(tmp_path / "v.mp4"),
            audio_path=None,
            part_paths={},
            reader=reader,
            cancel=None,
        )
    finally:
        store.release(BOOKING)
    assert known.findings == [] and known.coverage.share_frames >= 45


# ── the jobs over the routes ───────────────────────────────────────────────


class Files:
    """Stored files, Recall parts and R2 part URLs on loopback."""

    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}
        self.parts: dict[int, bytes] = {}
        self.etag_missing = False

    def app(self) -> web.Application:
        app = web.Application(client_max_size=64 * 1024 * 1024)
        app.router.add_get("/f/{name}", self._get)
        app.router.add_get("/moved/{name}", self._moved)
        app.router.add_put("/part/{n}", self._put)
        return app

    async def _get(self, request: web.Request) -> web.Response:
        data = self.files.get(request.match_info["name"])
        return web.Response(status=404) if data is None else web.Response(body=data)

    async def _moved(self, request: web.Request) -> web.Response:
        return web.Response(status=302, headers={"Location": "/f/" + request.match_info["name"]})

    async def _put(self, request: web.Request) -> web.Response:
        data = await request.read()
        n = int(request.match_info["n"])
        self.parts[n] = data
        headers = {} if self.etag_missing else {"ETag": '"' + hashlib.md5(data).hexdigest() + '"'}  # noqa: S324 - S3's ETag
        return web.Response(status=200, headers=headers)


async def _jobs_world(tmp: Path, store: CaptureStore | None = None) -> tuple[World, Any, str, Files, str, Any]:
    w = World()
    api_runner, w.api_url = await start(w.api.app())
    w.api.base_url = w.api_url
    w.http = aiohttp.ClientSession()
    files = Files()
    files_runner, files_url = await start(files.app())
    w.runners.append(files_runner)
    watcher, url, buf = await w.add_watcher(capture=store, job_dir=str(tmp / "jobs"))
    watcher._job_deps = lambda: deps(tmp)
    return w, api_runner, url, files, files_url, watcher


async def _close(w: World, api_runner: Any) -> None:
    assert w.http is not None
    await w.http.close()
    # M10: every request the jobs made was valid under contracts v1.5, field by field
    assert w.api.contract_errors == [], w.api.contract_errors
    for runner in reversed(w.runners):
        await runner.cleanup()
    await api_runner.cleanup()


async def _poll(http: aiohttp.ClientSession, url: str, timeout: float = 60.0) -> dict[str, Any]:
    body: dict[str, Any] = {}

    async def done() -> bool:
        nonlocal body
        async with http.get(url, headers=AUTH) as r:
            body = await r.json()
        return body.get("status") in ("done", "failed")

    deadline = asyncio.get_running_loop().time() + timeout
    while not await done():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError(f"job did not finish: {body}")
        await asyncio.sleep(0.1)
    return body


def test_postcall_job_over_the_routes_posts_post_call_flags(tmp_path: Path) -> None:
    async def body() -> None:
        w, api_runner, url, files, furl, watcher = await _jobs_world(tmp_path)
        try:
            video, audio = write_call(tmp_path)
            files.files["v.mp4"] = Path(video).read_bytes()
            files.files["a.ogg"] = Path(audio).read_bytes()
            w.api.jobs.add(JOB)
            assert w.http is not None
            payload = {
                "job_id": JOB,
                "booking_id": BOOKING,
                "session_id": None,
                "round_id": None,
                "recording_started_at": iso_ms(T0),
                "video_url": furl + "/f/v.mp4",
                "audio_url": furl + "/f/a.ogg",
                "rules": {},
                "candidate_only_inputs": None,
                "audio_started_at_ms": T0,
            }
            async with w.http.post(url + "/v1/postcall", json=payload, headers=AUTH) as r:
                assert r.status == 202 and await r.json() == {"job_id": JOB}
            async with w.http.post(url + "/v1/postcall", json=payload, headers=AUTH) as r:  # a client retry
                assert r.status == 202 and await r.json() == {"job_id": JOB}
            assert watcher.busy
            status = await _poll(w.http, url + f"/v1/postcall/{JOB}")
            assert status == {
                "status": "done",
                "coverage": {"video_s": status["coverage"]["video_s"], "audio_s": 40, "eyes_small_frames": 0},
                "offset_file_ms": 0,
                "offset_file_confidence": "none",
                "offset_audio_ms": 0,
                "offset_audio_confidence": "none",
                "source": "file",
                "error": None,
            }
            assert 34 <= status["coverage"]["video_s"] <= 37
            flags = [b for p, b in w.api.requests if p == "/flags"]
            assert sorted(f["rule_id"] for f in flags) == ["face_absent", "faces_multiple", "head_turned_while_speaking"]
            for f in flags:
                assert (f["origin"], f["epoch"], f["job_id"], f["participant_role"], f["participant_id"]) == (
                    "post_call",
                    0,
                    JOB,
                    "candidate",
                    None,
                )
                assert f["ended_at"] is not None and f["vlm_verdict"] is None and f["engine"] == "pb"
            assert len(w.api.still_done) >= 5 and not [p for p, _ in w.api.requests if p == "/flags/end"]
            # M1 (contracts v1.5 R21): every still request names the job, like its flag
            still_bodies = [b for p, b in w.api.requests if p.startswith("/flags/still")]
            assert still_bodies and all(b["job_id"] == JOB and b["epoch"] == 0 for b in still_bodies)
            assert w.api.unknown_field_errors == 0
            async with w.http.get(url + "/v1/postcall/" + JOB2, headers=AUTH) as r:
                assert r.status == 404 and await r.json() == {"error": "not_found"}
            async with w.http.get(url + "/v1/compose/" + JOB, headers=AUTH) as r:  # another kind's id
                assert r.status == 404
            assert not os.listdir(tmp_path / "jobs")  # the downloads are gone
        finally:
            await _close(w, api_runner)

    run(body())


def test_r36_a_post_call_detection_answered_stills_false_sends_no_stills_and_the_job_is_done(tmp_path: Path) -> None:
    """Contracts v1.8 R36 through a whole post-call job: the API answers every faces_multiple flag
    ``stills: false``; the job never asks still-url or still-done for those detections, counts no
    failure, and the other rules' stills still upload."""

    async def body() -> None:
        w, api_runner, url, files, furl, watcher = await _jobs_world(tmp_path)
        try:
            video, audio = write_call(tmp_path)
            files.files["v.mp4"] = Path(video).read_bytes()
            files.files["a.ogg"] = Path(audio).read_bytes()
            w.api.jobs.add(JOB)
            w.api.stills_false_rules.add("faces_multiple")
            assert w.http is not None
            payload = {
                "job_id": JOB,
                "booking_id": BOOKING,
                "session_id": None,
                "round_id": None,
                "recording_started_at": iso_ms(T0),
                "video_url": furl + "/f/v.mp4",
                "audio_url": furl + "/f/a.ogg",
                "rules": {},
                "candidate_only_inputs": None,
                "audio_started_at_ms": T0,
            }
            async with w.http.post(url + "/v1/postcall", json=payload, headers=AUTH) as r:
                assert r.status == 202
            status = await _poll(w.http, url + f"/v1/postcall/{JOB}")
            assert status["status"] == "done" and status["error"] is None
            flags = {b["detection_id"]: b["rule_id"] for p, b in w.api.requests if p == "/flags"}
            assert sorted(flags.values()) == ["face_absent", "faces_multiple", "head_turned_while_speaking"]
            skipped = {d for d, rule in flags.items() if rule == "faces_multiple"}
            assert w.api.unrecorded == skipped and w.api.unrecorded_still_asks == 0
            asked = {b["detection_id"] for p, b in w.api.requests if p.startswith("/flags/still")}
            assert asked and not asked & skipped
            assert {d for d, _n in w.api.still_done} == asked
            log = w.watchers[0][2].getvalue()
            assert log.count('"r1_watch_stills_skipped"') == 1 and "r1_watch_still_failed" not in log
            assert not any(d in log for d in flags)
        finally:
            await _close(w, api_runner)

    run(body())


@pytest.mark.parametrize(
    ("video", "word"),
    [
        ("/moved/v.mp4", "redirect_refused"),
        ("/f/missing.mp4", "download_refused"),
        ("https://example.com/v.mp4", "host_not_allowed"),
        # our own store's links (video_url, audio_url) stay exact-list only: a Recall host is refused there
        ("https://us-west-2.recall.ai/v.mp4", "host_not_allowed"),
        ("https://bucket.s3.us-west-2.amazonaws.com/v.mp4", "host_not_allowed"),
        ("unknown_job", "unknown_job"),
    ],
)
def test_postcall_job_failures_end_with_a_closed_word(tmp_path: Path, video: str, word: str) -> None:
    async def body() -> None:
        w, api_runner, url, files, furl, _watcher = await _jobs_world(tmp_path)
        try:
            vpath, apath = write_call(tmp_path)
            files.files["v.mp4"] = Path(vpath).read_bytes()
            files.files["a.ogg"] = Path(apath).read_bytes()
            if word != "unknown_job":
                w.api.jobs.add(JOB)
            vurl = furl + "/f/v.mp4" if video == "unknown_job" else (video if video.startswith("https") else furl + video)
            payload = {
                "job_id": JOB,
                "booking_id": BOOKING,
                "session_id": None,
                "round_id": None,
                "recording_started_at": iso_ms(T0),
                "video_url": vurl,
                "audio_url": furl + "/f/a.ogg",
                "rules": {},
                "candidate_only_inputs": None,
                "audio_started_at_ms": T0,
            }
            assert w.http is not None
            async with w.http.post(url + "/v1/postcall", json=payload, headers=AUTH) as r:
                assert r.status == 202
            status = await _poll(w.http, url + f"/v1/postcall/{JOB}")
            assert (status["status"], status["error"]) == ("failed", word)
        finally:
            await _close(w, api_runner)

    run(body())


def _compose_payload(furl: str, parts: list[dict[str, Any]], job: str = JOB, audio: str = "a.ogg") -> dict[str, Any]:
    return {
        "job_id": job,
        "booking_id": BOOKING,
        "session_id": None,
        "audio_url": furl + "/f/" + audio,
        "upload": {"upload_id": "up-1", "part_urls": [furl + f"/part/{n}" for n in range(1, 5)], "part_bytes": 5 * 1024 * 1024},
        "fallback_parts": parts,
        "av_offset_ms": 0,
        "audio_started_at_ms": T0,
    }


def _colours(path: str) -> dict[str, int]:
    from r1_watch.mediafile import iter_video

    out = {"frames": 0, "red": 0, "green": 0, "blue": 0, "card": 0}
    for f in iter_video(path, 0):
        rgb, _ = f.image.to_rgb(160)
        a = np.asarray(rgb, dtype=np.int16)
        out["frames"] += 1
        out["red"] += int(((a[..., 0] > 150) & (a[..., 1] < 60) & (a[..., 2] < 60)).mean() > 0.02)
        out["green"] += int(((a[..., 1] > 60) & (a[..., 0] < 40) & (a[..., 2] < 40)).mean() > 0.2)
        out["blue"] += int(((a[..., 2] > 150) & (a[..., 0] < 60)).mean() > 0.3)
        out["card"] += int(abs(float(a.mean()) - 26) < 8 and float(a.std()) < 25)
    return out


def test_compose_from_the_capture_shows_only_the_candidate_and_uploads_equal_parts(tmp_path: Path) -> None:
    async def body() -> None:
        store = CaptureStore(str(tmp_path / "cap"), min_free_bytes=0)
        _capture(store, share=(8, 12))
        w, api_runner, url, files, furl, _watcher = await _jobs_world(tmp_path, store)
        try:
            make_ogg(str(tmp_path / "a.ogg"), bursts([(3, True), (21, False)]), silence(24))  # 24 s: the last 4 s have no camera
            files.files["a.ogg"] = (tmp_path / "a.ogg").read_bytes()
            assert w.http is not None
            async with w.http.get(url + f"/v1/capture/{BOOKING}", headers=AUTH) as r:
                held = await r.json()
            assert held["held"] is True and held["complete"] is True and held["webcam_s"] == 20 and held["machine"] == "local"
            cam_part = {"participant_id": 101, "type": "webcam", "start_abs_ms": T0, "duration_ms": 20_000, "url": furl + "/f/none.mp4"}
            async with w.http.post(url + "/v1/compose", json=_compose_payload(furl, [cam_part]), headers=AUTH) as r:
                assert r.status == 202
            status = await _poll(w.http, url + f"/v1/compose/{JOB}")
            assert status["status"] == "done", status
            assert (status["content"], status["width"], status["height"]) == ("composite_source", 1280, 720)
            assert abs(status["duration_ms"] - 24_000) <= 50
            blob = b"".join(files.parts[n] for n in sorted(files.parts))
            assert len(blob) == status["bytes"] and hashlib.sha256(blob).hexdigest() == status["sha256"]
            assert [p["n"] for p in status["parts"]] == sorted(files.parts) == [1]
            assert status["parts"][0]["etag"] == '"' + hashlib.md5(files.parts[1]).hexdigest() + '"'  # noqa: S324
            out = tmp_path / "out.mp4"
            out.write_bytes(blob)
            seen = _colours(str(out))
            assert seen["red"] == 0  # the other participant's camera never appears
            assert seen["blue"] >= 100 and seen["green"] >= 400 and seen["card"] >= 50  # share, camera, camera off (20 s + 2 s hold)
            async with w.http.get(url + f"/v1/capture/{BOOKING}", headers=AUTH) as r:
                assert (await r.json())["held"] is False  # deleted after the upload
        finally:
            await _close(w, api_runner)

    run(body())


def test_compose_falls_back_to_recall_parts_when_the_capture_does_not_cover_98_percent(tmp_path: Path) -> None:
    async def body() -> None:
        store = CaptureStore(str(tmp_path / "cap"), min_free_bytes=0)
        _capture(store, seconds=10)  # the capture saw 10 s; Recall says the camera was on for 20 s
        w, api_runner, url, files, furl, _watcher = await _jobs_world(tmp_path, store)
        try:
            make_ogg(str(tmp_path / "a.ogg"), tone(20), silence(20))
            files.files["a.ogg"] = (tmp_path / "a.ogg").read_bytes()
            make_mp4(str(tmp_path / "cam.mp4"), 20, lambda t: picture(640, 360, [(0.5, 0.5, 0.5, WHITE)], bg=(0, 90, 0)), size=(640, 360))
            files.files["cam.mp4"] = (tmp_path / "cam.mp4").read_bytes()
            parts = [{"participant_id": 101, "type": "webcam", "start_abs_ms": T0, "duration_ms": 20_000, "url": furl + "/f/cam.mp4"}]
            assert w.http is not None
            async with w.http.post(url + "/v1/compose", json=_compose_payload(furl, parts), headers=AUTH) as r:
                assert r.status == 202
            status = await _poll(w.http, url + f"/v1/compose/{JOB}")
            assert (status["status"], status["content"]) == ("done", "composite_360"), status
            async with w.http.get(url + f"/v1/capture/{BOOKING}", headers=AUTH) as r:
                assert (await r.json())["held"] is True  # not used, so not deleted by the job
        finally:
            await _close(w, api_runner)

    run(body())


@pytest.mark.parametrize("case", ["no_audio", "no_source", "no_etag"])
def test_compose_never_makes_a_video_without_audio_or_without_the_candidate(tmp_path: Path, case: str) -> None:
    async def body() -> None:
        w, api_runner, url, files, furl, _watcher = await _jobs_world(tmp_path, None)
        try:
            make_ogg(str(tmp_path / "a.ogg"), tone(5), silence(5))
            files.files["a.ogg"] = (tmp_path / "a.ogg").read_bytes()
            make_mp4(str(tmp_path / "cam.mp4"), 5, face)
            files.files["cam.mp4"] = (tmp_path / "cam.mp4").read_bytes()
            parts = (
                []
                if case == "no_source"
                else [{"participant_id": 101, "type": "webcam", "start_abs_ms": T0, "duration_ms": 5_000, "url": furl + "/f/cam.mp4"}]
            )
            files.etag_missing = case == "no_etag"
            payload = _compose_payload(furl, parts, audio="missing.ogg" if case == "no_audio" else "a.ogg")
            assert w.http is not None
            async with w.http.post(url + "/v1/compose", json=payload, headers=AUTH) as r:
                assert r.status == 202
            status = await _poll(w.http, url + f"/v1/compose/{JOB}")
            word = {"no_audio": "audio_unusable", "no_source": "no_video_source", "no_etag": "upload_no_etag"}[case]
            assert (status["status"], status["error"], status["content"], status["parts"]) == ("failed", word, None, [])
        finally:
            await _close(w, api_runner)

    run(body())


def test_capture_reader_coverage_and_delete_waits_for_a_reader(tmp_path: Path) -> None:
    store = CaptureStore(str(tmp_path / "cap"), min_free_bytes=0)
    _capture(store, share=(5, 9))
    reader = store.acquire(BOOKING)
    assert reader is not None and reader.candidate_pids() == {101} and reader.complete()
    cam = reader.intervals("webcam", {101})
    assert len(cam) == 1 and 19_900 <= cam[0][1] - cam[0][0] <= 20_100
    assert reader.intervals("screenshare", {101})[0][0] == T0 + 5000
    first = next(reader.access_units(101, "webcam"))
    assert first[0] == T0 and first[1][:4] in (b"\x00\x00\x00\x01", b"\x00\x00\x01\x67")
    assert store.delete(BOOKING) is True
    assert store.acquire(BOOKING) is None  # refused to new readers at once ...
    assert os.path.isdir(reader.path)  # ... but the job reading it keeps its files until release
    store.release(BOOKING)
    assert not os.path.isdir(reader.path)
    assert store.status(BOOKING) == {"held": False, "live": False, "webcam_s": 0, "share_s": 0, "complete": False}


def test_compose_request_is_strict(tmp_path: Path) -> None:
    from r1_watch.compose import parse_compose
    from r1_watch.postcall import RequestError

    good = _compose_payload("https://r2.example", [])
    assert parse_compose(good).part_bytes == 5 * 1024 * 1024
    for mutate, field in (
        (lambda b: b.update(extra=1), "extra"),
        (lambda b: b.update(audio_url=None), "audio_url"),
        (lambda b: b["upload"].update(part_urls=[]), "upload"),
        (lambda b: b.update(fallback_parts=[{"participant_id": 1}]), "fallback_parts"),
        (lambda b: b.update(av_offset_ms=True), "av_offset_ms"),
        (lambda b: b.update(audio_started_at_ms="1"), "audio_started_at_ms"),
        (lambda b: b.update(audio_started_at_ms=-1), "audio_started_at_ms"),
        (lambda b: b.update(job_id="x"), "job_id"),
    ):
        body = _compose_payload("https://r2.example", [])
        mutate(body)
        with pytest.raises(RequestError) as exc:
            parse_compose(body)
        assert exc.value.field == field


# ── task B4: contracts v1.5 conformance (H3, M1, M6) ────────────────────────


def test_h3_postcall_request_follows_r19() -> None:
    from r1_watch.postcall import RequestError

    assert req().audio_started_ms == T0 and req(audio_started_at_ms=T0 + 5).audio_nominal_ms == T0 + 5
    assert req(audio_started_at_ms=None).audio_nominal_ms == T0  # an API older than v1.5
    parts = [{"participant_id": 101, "type": "webcam", "start_abs_ms": T0, "duration_ms": 1000, "url": "https://x/p"}]
    assert req(candidate_only_inputs={"capture": False, "parts": parts}).candidate_only.parts[0].participant_id == 101
    for over, field in (
        ({"audio_started_at_ms": "x"}, "audio_started_at_ms"),
        ({"audio_started_at_ms": True}, "audio_started_at_ms"),
        ({"candidate_only_inputs": {"capture": True}}, "candidate_only_inputs"),
        ({"candidate_only_inputs": {"parts": []}}, "candidate_only_inputs"),
        ({"candidate_only_inputs": {"capture": True, "parts": [], "x": 1}}, "candidate_only_inputs"),
        ({"video_url": None, "audio_url": None}, "audio_url"),
    ):
        with pytest.raises(RequestError) as exc:
            req(**over)
        assert exc.value.field == field


def test_h3_the_worker_audio_is_placed_at_audio_started_at_ms(tmp_path: Path) -> None:
    """The OGG's nominal start is ``audio_started_at_ms`` (R19), not ``recording_started_at``: the
    same OGG two seconds later moves every speech-gated episode two seconds later."""
    video, audio = write_call(tmp_path)

    def head_start(audio_started: int) -> int:
        result = analyse(
            req(audio_started_at_ms=audio_started),
            deps(tmp_path),
            video_path=video,
            audio_path=audio,
            part_paths={},
            reader=None,
            cancel=None,
        )
        assert result.offset_audio.confidence == "none"  # nothing to measure against: nominal
        heads = [f.episode for f in result.findings if f.episode.rule_id == "head_turned_while_speaking"]
        assert len(heads) == 1
        return heads[0].started_ms

    assert abs(head_start(T0 + 2_000) - head_start(T0) - 2_000) <= 250


def test_h3_compose_places_parts_by_r22() -> None:
    from r1_watch.compose import nominal_audio_start, parse_compose

    body = _compose_payload("https://r2.example", [])
    body.update(audio_started_at_ms=T0 + 3_000, av_offset_ms=500)
    request = parse_compose(body)
    # a frame of absolute time t sits at t - audio_started_at_ms + av_offset_ms in the output
    zero = nominal_audio_start(request, first_cam=T0)
    t = T0 + 10_000
    assert t - zero == t - (T0 + 3_000) + 500
    # an API older than v1.5: the earliest camera time
    body.pop("audio_started_at_ms")
    body["av_offset_ms"] = 0
    assert nominal_audio_start(parse_compose(body), first_cam=T0 + 7) == T0 + 7


def test_m6_capture_status_has_every_r23_field_when_nothing_is_held(tmp_path: Path) -> None:
    async def body() -> None:
        store = CaptureStore(str(tmp_path / "cap"), min_free_bytes=0)
        w, api_runner, url, _files, _furl, _watcher = await _jobs_world(tmp_path, store)
        try:
            assert w.http is not None
            async with w.http.get(url + f"/v1/capture/{BOOKING}", headers=AUTH) as r:
                got = await r.json()
            assert got == {"held": False, "live": False, "webcam_s": 0, "share_s": 0, "complete": False, "machine": "local"}
        finally:
            await _close(w, api_runner)

    run(body())


def test_m10_the_fake_api_refuses_a_post_call_still_without_its_job() -> None:
    async def body() -> None:
        w = World()
        runner, api_url = await start(w.api.app())
        w.api.jobs.add(JOB)
        flag = {
            "booking_id": BOOKING,
            "epoch": 0,
            "origin": "post_call",
            "detection_id": "d1d1d1d1-0000-4000-8000-000000000001",
            "rule_id": "face_absent",
            "rule_version": "r1-integrity-v1",
            "engine": "pb",
            "participant_role": "candidate",
            "participant_id": None,
            "started_at": iso_ms(T0),
            "ended_at": iso_ms(T0 + 1000),
            "measured": {},
            "thresholds": {},
            "vlm_verdict": None,
            "job_id": JOB,
        }
        base = "/api/internal/r1/integrity/v1"
        try:
            async with aiohttp.ClientSession(headers={"Authorization": f"Bearer {w.api.secret}"}) as http:
                async with http.post(api_url + base + "/flags", json=flag) as r:
                    assert r.status == 200
                still = {
                    "booking_id": BOOKING,
                    "epoch": 0,
                    "detection_id": "d1d1d1d1-0000-4000-8000-000000000001",
                    "n": 1,
                    "bytes": 1,
                    "sha256": "0" * 64,
                }
                async with http.post(api_url + base + "/flags/still-url", json=still) as r:
                    assert r.status == 400 and (await r.json())["field"] == "job_id"
                async with http.post(api_url + base + "/flags/still-url", json={**still, "job_id": JOB}) as r:
                    assert r.status == 200
        finally:
            await runner.cleanup()

    run(body())
