"""The candidate-only composite for a multi-person call (design 1.3 "Multi-person handling", 1.5;
contracts 4.5).

One MP4 (H.264 High + AAC, 1280x720, 30 fps, ``+faststart``) that shows the CANDIDATE ONLY:

- the candidate's camera fills the frame (fitted, black bars where the aspect differs);
- while the candidate shares the screen, the share fills the frame and the camera is an inset in the
  bottom-right corner (at most 320x180: one corner, never more);
- a plain "Camera off" card where there is no camera picture (no person, no interviewer, no name);
- the worker's audio (both channels mixed to mono, so both voices are centred) is the master
  timeline: the video runs exactly as long as the audio.

Source, in order:
1. ``composite_source``: this machine's temporary capture of the candidate's own live H.264, at
   source resolution, when it covers at least 98% of the candidate's camera-on time (the camera-on
   time is the union of Recall's webcam parts in ``fallback_parts``; without parts, only a capture
   whose socket sessions have no gap of 10 s or more is used).
2. ``composite_360``: Recall's separate 360p parts in ``fallback_parts`` (the candidate's ids only).
3. Otherwise the job fails with ``no_video_source``. A missing or unusable audio file fails it with
   ``audio_unusable``: a video is never produced without audio.

Which ids are the candidate: the participant ids in ``fallback_parts`` (the API's sticky map); with
no parts, the ids whose latest capture map row is ``candidate``. Streams of any other id are never
read, so no other participant can appear.

Clock (contracts v1.5 R22): the worker's audio is the master timeline and its first sample is at
``audio_started_at_ms`` (absolute); a camera or share frame of absolute time ``t`` is placed at
``t - audio_started_at_ms + av_offset_ms`` in the output (``av_offset_ms`` is only the calibration
constant, default 0). When the capture holds the live energy envelopes, the audio is MEASURED
against them (design 1.7) and a good or low measurement replaces the nominal placement. A request
without ``audio_started_at_ms`` (an API older than v1.5) falls back to the earliest camera time
known (the first webcam part's ``start_abs_ms``, else the capture's first camera time).

The file is written to the job's disk folder, hashed (sha256), uploaded in equal parts of
``part_bytes`` (the last shorter) to the presigned part URLs, and deleted; the etags go back to the
API, which completes the multipart upload. The capture is deleted after a successful upload.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import tempfile
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from fractions import Fraction
from typing import Any

import numpy as np

from . import align
from .capture import CaptureReader, interval_overlap, interval_total, merge_intervals
from .contracts import UUID_RE
from .media import DecodedFrame
from .postcall import Part, RequestError, parse_parts

WIDTH, HEIGHT, FPS = 1280, 720, 30
INSET_W, INSET_H, INSET_MARGIN = 320, 180, 16
CAMERA_HOLD_MS = 2_000  # a frame stands for its camera for at most this long
MIN_COVERAGE = 0.98
AUDIO_RATE = 48_000
AAC_FRAME = 1024
COMPOSE_DEADLINE_S = 60 * 60
MAX_DURATION_MS = 4 * 3600 * 1000
FIELDS = frozenset({"job_id", "booking_id", "session_id", "audio_url", "upload", "fallback_parts", "av_offset_ms", "audio_started_at_ms"})
UPLOAD_FIELDS = frozenset({"upload_id", "part_urls", "part_bytes"})
CARD_BG = (24, 24, 28)
CARD_FG = (200, 200, 205)


@dataclass(frozen=True)
class ComposeRequest:
    job_id: str
    booking_id: str
    session_id: str | None
    audio_url: str
    upload_id: str
    part_urls: tuple[str, ...]
    part_bytes: int
    fallback_parts: tuple[Part, ...]
    av_offset_ms: int
    #: contracts v1.5 R22: absolute time of the audio's first sample (None: an API older than v1.5)
    audio_started_ms: int | None = None


def parse_compose(body: object) -> ComposeRequest:
    if not isinstance(body, Mapping):
        raise RequestError("body")
    for key in body:
        if key not in FIELDS:
            raise RequestError(str(key))
    job_id, booking_id, session_id = body.get("job_id"), body.get("booking_id"), body.get("session_id")
    if not isinstance(job_id, str) or not UUID_RE.match(job_id):
        raise RequestError("job_id")
    if not isinstance(booking_id, str) or not UUID_RE.match(booking_id):
        raise RequestError("booking_id")
    if session_id is not None and (not isinstance(session_id, str) or not UUID_RE.match(session_id)):
        raise RequestError("session_id")
    audio_url = body.get("audio_url")
    if not isinstance(audio_url, str) or not audio_url or len(audio_url) > 8192:
        raise RequestError("audio_url")
    upload = body.get("upload")
    if not isinstance(upload, Mapping) or set(upload) != UPLOAD_FIELDS:
        raise RequestError("upload")
    upload_id, urls, part_bytes = upload.get("upload_id"), upload.get("part_urls"), upload.get("part_bytes")
    if not isinstance(upload_id, str) or not upload_id or len(upload_id) > 1024:
        raise RequestError("upload")
    if not isinstance(urls, list) or not urls or len(urls) > 1000 or not all(isinstance(u, str) and 0 < len(u) <= 8192 for u in urls):
        raise RequestError("upload")
    if isinstance(part_bytes, bool) or not isinstance(part_bytes, int) or part_bytes <= 0:
        raise RequestError("upload")
    parts = parse_parts(body.get("fallback_parts", []), "fallback_parts")
    offset = body.get("av_offset_ms", 0)
    if isinstance(offset, bool) or not isinstance(offset, int) or abs(offset) > 24 * 3600 * 1000:
        raise RequestError("av_offset_ms")
    started = body.get("audio_started_at_ms")
    if started is not None and (isinstance(started, bool) or not isinstance(started, int) or not 0 <= started <= 2**53):
        raise RequestError("audio_started_at_ms")
    return ComposeRequest(job_id, booking_id, session_id, audio_url, upload_id, tuple(urls), part_bytes, parts, offset, started)


def compose_status_body(job: Any, result: dict[str, Any] | None) -> dict[str, Any]:
    """``GET /v1/compose/<id>`` (contracts 4.5); facts are null / 0 until the job is done."""
    r = result or {}
    return {
        "status": job.status,
        "content": r.get("content"),
        "bytes": int(r.get("bytes", 0)),
        "sha256": r.get("sha256"),
        "duration_ms": int(r.get("duration_ms", 0)),
        "width": int(r.get("width", 0)),
        "height": int(r.get("height", 0)),
        "parts": list(r.get("parts", [])),
        "error": job.error,
    }


# ── source choice ───────────────────────────────────────────────────────────


@dataclass
class Plan:
    content: str  # composite_source | composite_360
    pids: set[int]
    coverage: float


def choose_source(req: ComposeRequest, reader: CaptureReader | None) -> Plan | None:
    parts_pids = {p.participant_id for p in req.fallback_parts}
    cam_parts = [p for p in req.fallback_parts if p.type == "webcam"]
    if reader is not None:
        pids = parts_pids or reader.candidate_pids()
        captured = reader.intervals("webcam", pids) if pids else []
        if captured:
            if cam_parts:
                on = merge_intervals([(p.start_abs_ms, p.start_abs_ms + p.duration_ms) for p in cam_parts])
                total = interval_total(on)
                cov = interval_overlap(captured, on) / total if total > 0 else 0.0
                if cov >= MIN_COVERAGE:
                    return Plan("composite_source", pids, cov)
            elif reader.complete():
                return Plan("composite_source", pids, 1.0)
    if cam_parts:
        return Plan("composite_360", parts_pids, 0.0)
    return None


def nominal_audio_start(req: ComposeRequest, first_cam: int | None) -> int:
    """The absolute time the output's 0 stands for. R22: a frame of absolute time ``t`` is placed at
    ``t - audio_started_at_ms + av_offset_ms``, so the output's 0 is ``audio_started_at_ms -
    av_offset_ms``. Without the field (an API older than v1.5): the earliest camera time known."""
    from .mediafile import MediaError

    if req.audio_started_ms is not None:
        return req.audio_started_ms - req.av_offset_ms
    anchor = min((p.start_abs_ms for p in req.fallback_parts if p.type == "webcam"), default=None)
    if anchor is None:
        anchor = first_cam
    if anchor is None:
        raise MediaError("no_video_source")
    return anchor - req.av_offset_ms


# ── drawing ─────────────────────────────────────────────────────────────────


def fit(src_w: int, src_h: int, box_w: int, box_h: int) -> tuple[int, int]:
    """Largest even size of the source's aspect inside the box."""
    scale = min(box_w / max(1, src_w), box_h / max(1, src_h))
    w = max(2, int(src_w * scale) // 2 * 2)
    h = max(2, int(src_h * scale) // 2 * 2)
    return min(w, box_w), min(h, box_h)


Planes = tuple[np.ndarray, np.ndarray, np.ndarray]  # Y, U, V of a yuv420p picture (even sizes)
BLACK_Y, BLACK_UV = 16, 128  # limited-range black


def yuv_fit(frame: DecodedFrame, box_w: int, box_h: int) -> Planes:
    """The frame scaled to fit the box, as yuv420p planes (one swscale step, bilinear)."""
    w, h = fit(frame.width, frame.height, box_w, box_h)
    av_frame = getattr(frame.image, "_frame", None)
    if av_frame is not None:
        arr = av_frame.reformat(width=w, height=h, format="yuv420p", interpolation="BILINEAR").to_ndarray()
    else:  # fakes: draw their RGB through PyAV
        import av

        rgb, _ = frame.image.to_rgb(max(w, h))
        src = av.VideoFrame.from_ndarray(np.ascontiguousarray(np.asarray(rgb, dtype=np.uint8)), format="rgb24")
        arr = src.reformat(width=w, height=h, format="yuv420p").to_ndarray()
    return split_planes(arr, w, h)


def split_planes(arr: np.ndarray, w: int, h: int) -> Planes:
    y = arr[:h, :w]
    uv = arr[h:].reshape(-1)
    u = uv[: (w // 2) * (h // 2)].reshape(h // 2, w // 2)
    v = uv[(w // 2) * (h // 2) : 2 * (w // 2) * (h // 2)].reshape(h // 2, w // 2)
    return y, u, v


def camera_off_card() -> Planes:
    import av
    from PIL import Image, ImageDraw, ImageFont

    img = Image.new("RGB", (WIDTH, HEIGHT), CARD_BG)
    draw_ = ImageDraw.Draw(img)
    try:
        font: Any = ImageFont.load_default(size=44)
    except TypeError:  # an old Pillow without the sized default font
        font = ImageFont.load_default()
    text = "Camera off"
    box = draw_.textbbox((0, 0), text, font=font)
    tw, th = box[2] - box[0], box[3] - box[1]
    draw_.text(((WIDTH - tw) // 2 - box[0], (HEIGHT - th) // 2 - box[1]), text, fill=CARD_FG, font=font)
    rgb = np.ascontiguousarray(np.asarray(img, dtype=np.uint8))
    arr = av.VideoFrame.from_ndarray(rgb, format="rgb24").reformat(format="yuv420p").to_ndarray()
    y, u, v = split_planes(arr, WIDTH, HEIGHT)
    return y.copy(), u.copy(), v.copy()


def _blank() -> Planes:
    return (
        np.full((HEIGHT, WIDTH), BLACK_Y, dtype=np.uint8),
        np.full((HEIGHT // 2, WIDTH // 2), BLACK_UV, dtype=np.uint8),
        np.full((HEIGHT // 2, WIDTH // 2), BLACK_UV, dtype=np.uint8),
    )


def _paste(canvas: Planes, pic: Planes, x: int, y: int) -> None:
    x, y = x // 2 * 2, y // 2 * 2
    py, pu, pv = pic
    h, w = py.shape
    canvas[0][y : y + h, x : x + w] = py
    canvas[1][y // 2 : y // 2 + h // 2, x // 2 : x // 2 + w // 2] = pu
    canvas[2][y // 2 : y // 2 + h // 2, x // 2 : x // 2 + w // 2] = pv


def draw(cam: Planes | None, share: Planes | None, card: Planes) -> Planes:
    """One output picture. ``cam`` is fitted to the full frame (no share) or to the inset (share)."""
    if share is None and cam is None:
        return card
    canvas = _blank()
    main = share if share is not None else cam
    assert main is not None
    _paste(canvas, main, (WIDTH - main[0].shape[1]) // 2, (HEIGHT - main[0].shape[0]) // 2)
    if share is not None and cam is not None:
        h, w = cam[0].shape
        assert h <= INSET_H and w <= INSET_W
        y0 = HEIGHT - INSET_MARGIN - INSET_H + (INSET_H - h) // 2
        x0 = WIDTH - INSET_MARGIN - INSET_W + (INSET_W - w) // 2
        _paste(canvas, cam, x0, y0)
    return canvas


def to_frame(pic: Planes) -> Any:
    import av

    y, u, v = pic
    flat = np.concatenate([y.reshape(-1), u.reshape(-1), v.reshape(-1)]).reshape(HEIGHT * 3 // 2, WIDTH)
    return av.VideoFrame.from_ndarray(flat, format="yuv420p")


class _Track:
    """The latest frame at or before a time, from a time-ordered frame iterator."""

    def __init__(self, frames: Iterator[DecodedFrame] | None, on: list[tuple[int, int]] | None = None) -> None:
        self._it = frames
        self._next: DecodedFrame | None = None
        self.cur: DecodedFrame | None = None
        self._on = on
        self._pull()

    def _pull(self) -> None:
        if self._it is None:
            self._next = None
            return
        self._next = next(self._it, None)

    def at(self, t: int) -> DecodedFrame | None:
        while self._next is not None and self._next.t_ms <= t:
            self.cur = self._next
            self._pull()
        if self.cur is None or t - self.cur.t_ms > CAMERA_HOLD_MS:
            return None
        if self._on is not None and not any(a <= t < b for a, b in self._on):
            return None
        return self.cur


# ── encoding (blocking; the job's worker thread) ────────────────────────────


def _audio_mono(path: str, cancel: Any) -> Iterator[np.ndarray]:
    from .mediafile import iter_audio

    for _t, chunk in iter_audio(path, rate=AUDIO_RATE, chunk_ms=500, cancel=cancel):
        yield chunk.mean(axis=1).astype(np.float32) if chunk.shape[1] > 1 else chunk[:, 0]


def _video_encoder(container: Any) -> Any:
    last: Exception | None = None
    for name in ("libx264", "h264"):
        try:
            stream = container.add_stream(name, rate=FPS)
        except Exception as exc:  # noqa: BLE001
            last = exc
            continue
        stream.width, stream.height, stream.pix_fmt = WIDTH, HEIGHT, "yuv420p"
        stream.codec_context.time_base = Fraction(1, FPS)
        stream.codec_context.gop_size = 2 * FPS
        if name == "libx264":
            stream.codec_context.options = {"preset": "veryfast", "crf": "23", "profile": "high"}
        return stream
    raise RuntimeError("encoder_unavailable") from last


def render(
    out_path: str,
    audio_path: str,
    audio_abs0: int,
    cam_frames: Iterator[DecodedFrame] | None,
    share_frames: Iterator[DecodedFrame] | None,
    share_on: list[tuple[int, int]] | None,
    *,
    cancel: Any = None,
) -> dict[str, int]:
    """Write the composite. Returns {"duration_ms", "frames", "camera_frames", "share_frames"}."""
    import av

    from .mediafile import MediaError, probe

    try:
        info = probe(audio_path)
    except MediaError:
        raise MediaError("audio_unusable") from None
    if not info.has_audio:
        raise MediaError("audio_unusable")
    container = av.open(out_path, mode="w", format="mp4", options={"movflags": "+faststart"})
    try:
        try:
            vstream = _video_encoder(container)
        except RuntimeError:
            raise MediaError("encoder_unavailable") from None
        astream = container.add_stream("aac", rate=AUDIO_RATE)
        astream.layout = "mono"
        astream.bit_rate = 96_000
        fifo = av.AudioFifo()
        card = camera_off_card()
        cam_track = _Track(cam_frames)
        share_track = _Track(share_frames, share_on)
        audio = _audio_mono(audio_path, cancel)
        audio_done = False
        samples_in = 0
        samples_out = 0
        last_key: tuple[int, int] | None = None
        last_frame: Any = None
        frame_i = 0
        stats = {"camera_frames": 0, "share_frames": 0}

        def encode_audio(final: bool) -> None:
            nonlocal samples_out
            while fifo.samples >= AAC_FRAME or (final and fifo.samples > 0):
                f = fifo.read(min(AAC_FRAME, fifo.samples))
                f.pts = samples_out
                f.time_base = Fraction(1, AUDIO_RATE)
                samples_out += f.samples
                for packet in astream.encode(f):
                    container.mux(packet)

        while True:
            if cancel is not None and cancel.is_set():
                raise MediaError("cancelled")
            tau = frame_i * 1000 // FPS
            # keep the audio a little ahead of the picture (the muxer interleaves by time)
            while not audio_done and samples_in * 1000 // AUDIO_RATE < tau + 500:
                chunk = next(audio, None)
                if chunk is None:
                    audio_done = True
                    break
                af = av.AudioFrame.from_ndarray(chunk.reshape(1, -1), format="flt", layout="mono")
                af.sample_rate = AUDIO_RATE
                fifo.write(af)
                samples_in += len(chunk)
                encode_audio(False)
            if samples_in * 1000 // AUDIO_RATE > MAX_DURATION_MS:
                raise MediaError("audio_too_long")
            if audio_done and tau >= samples_in * 1000 // AUDIO_RATE:
                break
            t_abs = audio_abs0 + tau
            cam = cam_track.at(t_abs)
            share = share_track.at(t_abs)
            key = (id(cam) if cam is not None else 0, id(share) if share is not None else 0)
            if key != last_key or last_frame is None:
                cam_pic = None
                if cam is not None:
                    cam_pic = yuv_fit(cam, INSET_W, INSET_H) if share is not None else yuv_fit(cam, WIDTH, HEIGHT)
                share_pic = yuv_fit(share, WIDTH, HEIGHT) if share is not None else None
                last_frame = to_frame(draw(cam_pic, share_pic, card))
                last_key = key
            stats["camera_frames"] += cam is not None
            stats["share_frames"] += share is not None
            last_frame.pts = frame_i
            last_frame.time_base = Fraction(1, FPS)
            for packet in vstream.encode(last_frame):
                container.mux(packet)
            frame_i += 1
        encode_audio(True)
        for packet in astream.encode(None):
            container.mux(packet)
        for packet in vstream.encode(None):
            container.mux(packet)
    finally:
        container.close()
    if samples_in == 0:
        raise MediaError("audio_unusable")
    return {"duration_ms": samples_in * 1000 // AUDIO_RATE, "frames": frame_i, **stats}


def build(
    req: ComposeRequest, reader: CaptureReader | None, part_paths: dict[int, str], audio_path: str, out_path: str, cancel: Any
) -> dict[str, Any]:
    """Pick the source, place the audio, render. Blocking."""
    import heapq

    from .mediafile import MediaError, iter_annexb, iter_video

    plan = choose_source(req, reader)
    if plan is None:
        raise MediaError("no_video_source")
    share_parts = [p for p in req.fallback_parts if p.type == "screenshare"]
    cam_iter: Iterator[DecodedFrame] | None
    share_iter: Iterator[DecodedFrame] | None
    share_on: list[tuple[int, int]] | None = None
    if plan.content == "composite_source":
        assert reader is not None
        cam_keys = sorted(pid for pid, kind in reader.streams if kind == "webcam" and pid in plan.pids)
        share_keys = sorted(pid for pid, kind in reader.streams if kind == "screenshare" and pid in plan.pids)
        cam_iter = heapq.merge(*(iter_annexb(reader.access_units(pid, "webcam"), cancel=cancel) for pid in cam_keys), key=lambda f: f.t_ms)
        share_iter = heapq.merge(
            *(iter_annexb(reader.access_units(pid, "screenshare"), cancel=cancel) for pid in share_keys), key=lambda f: f.t_ms
        )
        first_cam = min(
            (t for (pid, k), idx in reader.streams.items() if k == "webcam" and pid in plan.pids for t, _o, _s in idx.rows[:1]),
            default=None,
        )
    else:
        cam_iter = heapq.merge(
            *(
                iter_video(part_paths[i], p.start_abs_ms, cancel=cancel)
                for i, p in enumerate(req.fallback_parts)
                if p.type == "webcam" and i in part_paths
            ),
            key=lambda f: f.t_ms,
        )
        share_iter = heapq.merge(
            *(
                iter_video(part_paths[i], p.start_abs_ms, cancel=cancel)
                for i, p in enumerate(req.fallback_parts)
                if p.type == "screenshare" and i in part_paths
            ),
            key=lambda f: f.t_ms,
        )
        share_on = merge_intervals([(p.start_abs_ms, p.start_abs_ms + p.duration_ms) for p in share_parts])
        first_cam = None
    audio_abs0 = nominal_audio_start(req, first_cam)
    measured = "none"
    if reader is not None:
        from .postcall import _energy_from_audio, _live_envelopes

        live_mix, _cand = _live_envelopes(reader, plan.pids)
        ogg_mix, _l, _r, _end = _energy_from_audio(audio_path, cancel)
        off = align.measure(live_mix, ogg_mix, nominal_ms=audio_abs0, max_lag_ms=600_000)
        if off.confidence != "none":
            audio_abs0 += off.offset_ms
            measured = off.confidence
    stats = render(out_path, audio_path, audio_abs0, cam_iter, share_iter, share_on, cancel=cancel)
    return {"content": plan.content, "coverage": plan.coverage, "clock": measured, **stats}


async def run_compose(job: Any, req: ComposeRequest, ctx: Any) -> dict[str, Any]:
    from .jobs import JobFailed
    from .mediafile import MediaError, probe
    from .transfer import JobBudget, TransferError, download, sha256_file, upload_parts

    os.makedirs(ctx.deps.work_root, mode=0o700, exist_ok=True)
    work = tempfile.mkdtemp(prefix="cmp-", dir=ctx.deps.work_root)
    reader: CaptureReader | None = None
    used_capture = False
    uploaded = False
    try:
        budget = JobBudget()
        audio_path = os.path.join(work, "audio.ogg")
        try:
            await download(ctx.http, req.audio_url, audio_path, ctx.allowed_hosts, budget, ctx.limits)
        except TransferError as exc:
            raise JobFailed("audio_unusable" if exc.word in ("download_refused", "download_empty") else exc.word) from None
        if ctx.capture is not None:
            reader = await asyncio.to_thread(ctx.capture.acquire, req.booking_id)
        plan = choose_source(req, reader)
        part_paths: dict[int, str] = {}
        if plan is not None and plan.content == "composite_360":
            try:
                for i, part in enumerate(req.fallback_parts):
                    path = os.path.join(work, f"part{i}.mp4")
                    await download(ctx.http, part.url, path, ctx.allowed_hosts, budget, ctx.limits, recall_media=True)
                    part_paths[i] = path
            except TransferError as exc:
                raise JobFailed(exc.word) from None
        out_path = os.path.join(work, "composite.mp4")
        try:
            facts = await asyncio.to_thread(
                build,
                req,
                reader if plan is not None and plan.content == "composite_source" else None,
                part_paths,
                audio_path,
                out_path,
                job.cancel,
            )
        except MediaError as exc:
            raise JobFailed(exc.word) from None
        used_capture = facts["content"] == "composite_source"
        info = await asyncio.to_thread(probe, out_path)
        if not info.has_video or not info.has_audio or info.width != WIDTH or info.height != HEIGHT:
            raise JobFailed("output_invalid")
        size = os.path.getsize(out_path)
        digest = await asyncio.to_thread(sha256_file, out_path)
        try:
            parts = await upload_parts(ctx.http, out_path, list(req.part_urls), req.part_bytes, ctx.allowed_hosts, budget)
        except TransferError as exc:
            raise JobFailed(exc.word) from None
        uploaded = True
        return {
            "content": facts["content"],
            "bytes": size,
            "sha256": digest,
            "duration_ms": int(facts["duration_ms"]),
            "width": WIDTH,
            "height": HEIGHT,
            "parts": parts,
        }
    finally:
        if reader is not None and ctx.capture is not None:
            ctx.capture.release(req.booking_id)
        shutil.rmtree(work, ignore_errors=True)
        if used_capture and uploaded and ctx.capture is not None:
            # the composite is uploaded: the capture has served its purpose (design 1.3). On a
            # failure it stays (a retry may use it); the 24 h sweeper or capture/delete removes it.
            try:
                await asyncio.to_thread(ctx.capture.delete, req.booking_id)
                ctx.log.info("r1_watch_capture_deleted", had_capture=True)
            except Exception:  # noqa: BLE001
                pass
