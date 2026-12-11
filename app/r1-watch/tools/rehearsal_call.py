"""The watcher's side of the API rehearsal (``app/api/src/__tests__/r1-integrity-watcher-rehearsal.test.ts``).

Two commands, both with SYNTHETIC media only (drawn cartoon faces that MediaPipe's face detector
finds, tones and silence; no person's face or voice anywhere):

    python tools/rehearsal_call.py call --url ws://127.0.0.1:<port>/v1/recall/<booking>/ \
        --secret-env <NAME> --bot-id <uuid> --scenario full|drop [--hold-s 3]
    python tools/rehearsal_call.py media --out <folder>

``call`` signs each websocket upgrade exactly like Recall (``tools/fake_recall.py``) and streams real
H.264 access units (libx264, Annex B, SPS/PPS before every IDR, no B-frames) and 16 kHz PCM:

- ``full``: one socket. The bot (participant 100) and the candidate (101) join; the candidate's camera
  shows one face, then none for 10 s (``face_absent``), one again, then two faces for 8 s
  (``faces_multiple``), then one: 40 s, so the watcher's 30 s re-bind runs during the call. The socket
  is then held open ``--hold-s`` seconds and closed normally (the call ended).
- ``drop``: one socket shows a face, then none (an episode opens), and its TCP connection is cut
  without a close frame; after a short pause a NEW signed socket connects (the API raises the epoch),
  continues with no face, then a face, and closes normally.

``media`` writes the stored recordings of call ``full`` into the folder: ``audio.ogg`` (the worker's
stereo Opus: left = the candidate side, right = the interviewer) and ``part.mp4`` (a 360p separate
webcam part like Recall's, the same scenes), and prints their facts as JSON. (The stored candidate-only
file the post-call job reads last is the watcher's own composite.)

The media clock of a call starts at the wall clock when the command starts (Recall's absolute times),
and each message is sent when the wall clock reaches its media time (real time, as Recall streams). The test secret is read from the NAMED
environment variable (a throwaway ``whsec_`` value the rehearsal makes), never from the command line.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import time
from collections.abc import Callable, Iterator, Sequence
from fractions import Fraction
from pathlib import Path
from typing import Any

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fake_recall import audio_message, message_time_ms, participant_event, signed_headers, video_message  # noqa: E402

FPS = 10
SIZE = (640, 360)
BOT_PID = 100
CANDIDATE_PID = 101
AUDIO_CHUNK_MS = 100

# (seconds, faces in view) per scene
FULL_SCENES: tuple[tuple[float, int], ...] = ((8, 1), (10, 0), (6, 1), (8, 2), (8, 1))
DROP_FIRST: tuple[tuple[float, int], ...] = ((6, 1), (10, 0))
DROP_SECOND: tuple[tuple[float, int], ...] = ((6, 0), (6, 1))
DROP_SPEECH_FROM_S = 90.0


# ── pictures and sounds ─────────────────────────────────────────────────────


def draw_faces(n: int, size: tuple[int, int] = SIZE) -> np.ndarray:
    """A grey-blue background with ``n`` drawn frontal cartoon faces (0, 1 or 2)."""
    from PIL import Image, ImageDraw

    w, h = size
    img = Image.new("RGB", (w, h), (90, 110, 130))
    d = ImageDraw.Draw(img)
    s = h * (0.28 if n <= 1 else 0.25)
    centres = [(w / 2, h / 2)] if n == 1 else [(w * 0.3, h / 2), (w * 0.7, h / 2)] if n == 2 else []
    for cx, cy in centres:
        d.ellipse([cx - s * 0.75, cy - s, cx + s * 0.75, cy + s], fill=(224, 172, 140))
        for ex in (-0.3, 0.3):
            ey = cy - 0.25 * s
            d.ellipse([cx + ex * s - s * 0.13, ey - s * 0.07, cx + ex * s + s * 0.13, ey + s * 0.07], fill=(255, 255, 255))
            d.ellipse([cx + ex * s - s * 0.06, ey - s * 0.06, cx + ex * s + s * 0.06, ey + s * 0.06], fill=(40, 30, 20))
            d.line(
                [cx + ex * s - s * 0.18, cy - 0.42 * s, cx + ex * s + s * 0.18, cy - 0.45 * s],
                fill=(60, 40, 30),
                width=max(2, int(s * 0.05)),
            )
        d.polygon([(cx, cy - 0.15 * s), (cx - 0.1 * s, cy + 0.2 * s), (cx + 0.1 * s, cy + 0.2 * s)], fill=(200, 140, 110))
        d.ellipse([cx - 0.3 * s, cy + 0.4 * s, cx + 0.3 * s, cy + 0.55 * s], fill=(150, 60, 60))
    return np.asarray(img)


def faces_at(scenes: Sequence[tuple[float, int]], t_s: float) -> int:
    edge = 0.0
    for seconds, faces in scenes:
        edge += seconds
        if t_s < edge:
            return faces
    return scenes[-1][1]


def total_s(scenes: Sequence[tuple[float, int]]) -> float:
    return float(sum(s for s, _ in scenes))


def _speech_turns(seed: int = 44, seconds: float = 180.0) -> tuple[tuple[float, float, str], ...]:
    """An irregular, repeatable conversation: (start s, end s, who) with who = ``candidate`` or ``lexy``.

    Irregular on purpose: the post-call job aligns the stored files with the live audio by their
    speech envelopes, and a periodic pattern aligns equally well at every period.
    """
    import random

    rng = random.Random(seed)
    turns: list[tuple[float, float, str]] = []
    t = 0.3
    while t < seconds:
        talk = rng.uniform(1.0, 4.5)
        turns.append((t, t + talk, "candidate"))
        t += talk
        gap = rng.uniform(0.4, 3.0)
        if gap > 1.8:  # the interviewer answers in the longer gaps only
            turns.append((t + 0.3, t + gap - 0.3, "lexy"))
        t += gap
    return tuple(turns)


SPEECH = _speech_turns()


def speaking(who: str, t_s: float) -> bool:
    return any(a <= t_s < b for a, b, w in SPEECH if w == who)


def pcm16(seconds: float, loud: bool, freq: float = 220.0, rate: int = 16_000) -> bytes:
    n = int(seconds * rate)
    if not loud:
        return np.zeros(n, dtype="<i2").tobytes()
    t = np.arange(n) / rate
    return (0.3 * 32767 * np.sin(2 * np.pi * freq * t)).astype("<i2").tobytes()


def h264_units(scenes: Sequence[tuple[float, int]], *, t0_ms: int, skip_s: float = 0.0) -> list[tuple[int, bytes]]:
    """(abs_ms, Annex-B access unit) for the scenes from ``skip_s`` on, a fresh encoder (IDR first)."""
    import av

    w, h = SIZE
    ctx = av.CodecContext.create("libx264", "w")
    ctx.width, ctx.height, ctx.pix_fmt = w, h, "yuv420p"
    ctx.time_base = Fraction(1, FPS)
    ctx.framerate = Fraction(FPS, 1)
    ctx.gop_size = FPS * 2
    ctx.options = {"preset": "ultrafast", "tune": "zerolatency", "bframes": "0", "repeat-headers": "1", "crf": "30"}
    pictures = {n: draw_faces(n) for n in (0, 1, 2)}
    out: list[tuple[int, bytes]] = []
    first = int(round(skip_s * FPS))
    for i in range(first, int(total_s(scenes) * FPS)):
        frame = av.VideoFrame.from_ndarray(pictures[faces_at(scenes, i / FPS)], format="rgb24")
        frame.pts = i - first
        for packet in ctx.encode(frame):
            out.append((t0_ms + int((packet.pts + first) * 1000 / FPS), bytes(packet)))
    for packet in ctx.encode(None):
        out.append((t0_ms + int((packet.pts + first) * 1000 / FPS), bytes(packet)))
    return out


def call_messages(
    bot_id: str, scenes: Sequence[tuple[float, int]], t0_ms: int, *, skip_s: float = 0.0, joins: bool = True, speech_from_s: float = 0.0
) -> Iterator[dict[str, Any]]:
    """Recall-shaped messages in time order: joins, then video and the candidate's audio.

    ``speech_from_s``: where in the conversation (``SPEECH``) this call's audio starts, so two calls
    of one booking do not sound the same (their envelopes would align with each other)."""
    if joins:
        yield participant_event(bot_id, "join", BOT_PID, t0_ms)
        yield participant_event(bot_id, "join", CANDIDATE_PID, t0_ms)
    video = h264_units(scenes, t0_ms=t0_ms, skip_s=skip_s)
    audio_t = t0_ms + int(skip_s * 1000)
    end_ms = t0_ms + int(total_s(scenes) * 1000)
    for t, unit in video:
        while audio_t <= t and audio_t < end_ms:
            loud = speaking("candidate", speech_from_s + (audio_t - t0_ms) / 1000)
            yield audio_message(bot_id, CANDIDATE_PID, audio_t, pcm16(AUDIO_CHUNK_MS / 1000, loud))
            audio_t += AUDIO_CHUNK_MS
        yield video_message(bot_id, CANDIDATE_PID, t, unit)


# ── sockets ─────────────────────────────────────────────────────────────────


def _trace(what: str) -> None:
    """Progress on stderr (no ids, no secrets): the rehearsal shows it when a step fails."""
    print(f"{time.strftime('%H:%M:%S')} {what}", file=sys.stderr, flush=True)


async def _send_all(ws: Any, messages: Iterator[dict[str, Any]]) -> int:
    """Send in real time, as Recall does: a message goes when the wall clock reaches its media time."""
    sent = 0
    for msg in messages:
        t = message_time_ms(msg)
        if t is not None:
            wait = (t - time.time() * 1000) / 1000
            if wait > 0:
                await asyncio.sleep(wait)
        await ws.send_str(json.dumps(msg, separators=(",", ":")))
        sent += 1
    _trace(f"sent {sent} messages")
    return sent


def _abort(ws: Any) -> bool:
    """Cut the TCP connection under a client websocket without a close frame (a lost socket)."""
    for path in (("_response", "connection", "transport"), ("_conn", "transport")):
        obj: Any = ws
        for name in path:
            obj = getattr(obj, name, None)
            if obj is None:
                break
        if obj is not None and hasattr(obj, "abort"):
            obj.abort()
            return True
    return False


async def run_call(url: str, secret: str, bot_id: str, scenario: str, hold_s: float) -> dict[str, Any]:
    import aiohttp

    t0 = int(time.time() * 1000)
    out: dict[str, Any] = {"scenario": scenario, "t0_ms": t0}
    if scenario == "full":
        out["media_s"] = total_s(FULL_SCENES)
        async with aiohttp.ClientSession() as session:
            async with session.ws_connect(url, headers=signed_headers(secret), max_msg_size=8 * 1024 * 1024) as ws:
                _trace("connected")
                out["sent"] = await _send_all(ws, call_messages(bot_id, FULL_SCENES, t0))
                # Hold the call open so the watcher's 30 s re-bind (and anything it learns) runs. Not
                # receive(timeout=...): each heartbeat ping the watcher sends restarts that timeout.
                # The watcher sends nothing else, so a finished read means it closed the socket.
                reader = asyncio.ensure_future(ws.receive())
                done, _ = await asyncio.wait({reader}, timeout=hold_s)
                if reader in done:
                    _trace(f"the watcher closed the socket ({ws.close_code})")
                    out["closed_by_watcher"] = ws.close_code
                    return out
                _trace("closing")
                await ws.close()
                out["close_code"] = 1000
        return out
    if scenario == "drop":
        whole = DROP_FIRST + DROP_SECOND
        first_s = total_s(DROP_FIRST)
        out["media_s"] = total_s(whole)
        session_a = aiohttp.ClientSession()
        try:
            ws = await session_a.ws_connect(url, headers=signed_headers(secret), max_msg_size=8 * 1024 * 1024)
            out["sent_first"] = await _send_all(ws, call_messages(bot_id, DROP_FIRST, t0, speech_from_s=DROP_SPEECH_FROM_S))
            await asyncio.sleep(1.5)  # let the watcher take in what it was sent
            out["aborted"] = _abort(ws)
        finally:
            await session_a.close()
        await asyncio.sleep(1.5)
        async with aiohttp.ClientSession() as session:
            async with session.ws_connect(url, headers=signed_headers(secret), max_msg_size=8 * 1024 * 1024) as ws2:
                # a new socket: Recall sends the media from now on (the joins are not repeated)
                out["sent_second"] = await _send_all(
                    ws2, call_messages(bot_id, whole, t0, skip_s=first_s, joins=False, speech_from_s=DROP_SPEECH_FROM_S)
                )
                await asyncio.sleep(1.0)
                await ws2.close()
                out["close_code"] = 1000
        return out
    raise SystemExit("unknown scenario")


# ── stored media for the post-call and compose jobs ─────────────────────────


def _encode_audio(container: Any, stream: Any, samples: np.ndarray, rate: int) -> None:
    import av

    data = samples if samples.ndim == 2 else samples[None, :]
    layout = "stereo" if data.shape[0] == 2 else "mono"
    fifo = av.AudioFifo()
    frame = av.AudioFrame.from_ndarray(np.ascontiguousarray(data.astype(np.float32)), format="fltp", layout=layout)
    frame.sample_rate = rate
    fifo.write(frame)
    size = stream.codec_context.frame_size or 1024
    pts = 0
    while fifo.samples:
        f = fifo.read(min(size, fifo.samples))
        f.pts = pts
        f.time_base = Fraction(1, rate)
        pts += f.samples
        for packet in stream.encode(f):
            container.mux(packet)
    for packet in stream.encode(None):
        container.mux(packet)


def _tone(seconds: float, rate: int = 48_000, loud: Callable[[float], bool] = lambda _t: True, freq: float = 220.0) -> np.ndarray:
    t = np.arange(int(seconds * rate)) / rate
    wave = 0.3 * np.sin(2 * np.pi * freq * t)
    mask = np.array([loud(x) for x in t[:: rate // 10]]).repeat(rate // 10)[: len(t)]
    return (wave * mask).astype(np.float32)


def make_part(path: str, scenes: Sequence[tuple[float, int]], size: tuple[int, int]) -> None:
    """A separate webcam part as Recall stores it: H.264 video only."""
    import av

    w, h = size
    container = av.open(path, mode="w", format="mp4")
    vs = container.add_stream("libx264", rate=FPS)
    vs.width, vs.height, vs.pix_fmt = w, h, "yuv420p"
    vs.codec_context.options = {"preset": "ultrafast", "crf": "32"}
    pictures = {n: draw_faces(n, size) for n in (0, 1, 2)}
    for i in range(int(total_s(scenes) * FPS)):
        frame = av.VideoFrame.from_ndarray(pictures[faces_at(scenes, i / FPS)], format="rgb24")
        frame.pts = i
        frame.time_base = Fraction(1, FPS)
        for packet in vs.encode(frame):
            container.mux(packet)
    for packet in vs.encode(None):
        container.mux(packet)
    container.close()


def make_ogg(path: str, seconds: float) -> None:
    import av

    rate = 48_000
    left = _tone(seconds, rate, lambda t: speaking("candidate", t))
    right = _tone(seconds, rate, lambda t: speaking("lexy", t), 330.0)
    container = av.open(path, mode="w", format="ogg")
    stream = container.add_stream("libopus", rate=rate)
    stream.layout = "stereo"
    _encode_audio(container, stream, np.stack([left, right]), rate)
    container.close()


def make_media(folder: str) -> dict[str, Any]:
    os.makedirs(folder, exist_ok=True)
    scenes = FULL_SCENES  # the stored recording of call 1 ("full")
    files = {
        "audio": os.path.join(folder, "audio.ogg"),
        "part": os.path.join(folder, "part.mp4"),
    }
    make_ogg(files["audio"], total_s(scenes))
    make_part(files["part"], scenes, (480, 360))
    return {"seconds": total_s(scenes), "files": {k: {"name": os.path.basename(v), "bytes": os.path.getsize(v)} for k, v in files.items()}}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    call = sub.add_parser("call")
    call.add_argument("--url", required=True)
    call.add_argument("--secret-env", required=True)
    call.add_argument("--bot-id", required=True)
    call.add_argument("--scenario", choices=("full", "drop"), required=True)
    call.add_argument("--hold-s", type=float, default=3.0)
    media = sub.add_parser("media")
    media.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    if args.command == "media":
        print(json.dumps(make_media(args.out)))
        return 0
    secret = os.environ.get(args.secret_env, "")
    if not secret:
        print(json.dumps({"error": "missing_test_secret"}))
        return 2
    print(json.dumps(asyncio.run(run_call(args.url, secret, args.bot_id, args.scenario, args.hold_s))))
    return 0


if __name__ == "__main__":
    sys.exit(main())
