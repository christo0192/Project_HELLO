"""Fake Recall: sign the websocket upgrade like Recall does and stream a call into a watcher.

Library use (tests, rehearsals): ``signed_headers``, the message builders, ``synthetic_call`` and
``stream``. Command line:

    python tools/fake_recall.py --url ws://127.0.0.1:8080/v1/recall/<booking>/ \
        --secret-env R1_FAKE_RECALL_SECRET (--folder <capture folder> | --synthetic) [--pace]

The secret is read from the NAMED environment variable (a test ``whsec_`` secret, never a real
one). A capture folder holds ``messages.jsonl``: one Recall websocket message per line, exactly as
Recall sent it. ``--synthetic`` streams a two-minute call made of fake-codec frames
(``FAKE|w|h|key|faces``), which only a watcher running with ``--fake-engines`` can decode; for real
H.264, record a folder with real media.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import secrets
import sys
import time
from collections.abc import Iterable, Iterator, Mapping, Sequence
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from r1_watch.contracts import iso_ms  # noqa: E402
from r1_watch.signature import decode_secret, sign  # noqa: E402


def make_test_secret() -> str:
    return "whsec_" + base64.b64encode(secrets.token_bytes(32)).decode()


def signed_headers(secret_text: str, *, now_s: int | None = None, webhook_id: str | None = None) -> dict[str, str]:
    key = decode_secret(secret_text)
    if key is None:
        raise ValueError("bad_test_secret")
    ts = str(int(time.time()) if now_s is None else now_s)
    hid = webhook_id or "msg_" + secrets.token_hex(12)
    return {"webhook-id": hid, "webhook-timestamp": ts, "webhook-signature": sign(key, hid, ts, b"")}


def _participant(pid: int, is_host: bool = False) -> dict[str, Any]:
    return {"id": pid, "name": None, "is_host": is_host, "platform": "unknown", "extra_data": {}}


def _envelope(event: str, bot_id: str, inner: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "event": event,
        "data": {
            "data": dict(inner),
            "realtime_endpoint": {"id": "00000000-0000-4000-8000-000000000001", "metadata": {}},
            "recording": {"id": "00000000-0000-4000-8000-000000000002", "metadata": {}},
            "bot": {"id": bot_id, "metadata": {}},
        },
    }


def video_message(bot_id: str, pid: int, t_ms: int, payload: bytes, *, kind: str = "webcam", is_host: bool = False) -> dict[str, Any]:
    return _envelope(
        "video_separate_h264.data",
        bot_id,
        {
            "buffer": base64.b64encode(payload).decode(),
            "timestamp": {"relative": 0.0, "absolute": iso_ms(t_ms)},
            "type": kind,
            "participant": _participant(pid, is_host),
        },
    )


def audio_message(bot_id: str, pid: int, t_ms: int, pcm: bytes, *, is_host: bool = False) -> dict[str, Any]:
    return _envelope(
        "audio_separate_raw.data",
        bot_id,
        {
            "buffer": base64.b64encode(pcm).decode(),
            "timestamp": {"relative": 0.0, "absolute": iso_ms(t_ms)},
            "participant": _participant(pid, is_host),
        },
    )


def participant_event(bot_id: str, event: str, pid: int, t_ms: int, *, is_host: bool = False) -> dict[str, Any]:
    return _envelope(
        f"participant_events.{event}",
        bot_id,
        {"participant": _participant(pid, is_host), "timestamp": {"relative": 0.0, "absolute": iso_ms(t_ms)}, "data": None},
    )


def synthetic_call(
    bot_id: str,
    start_ms: int,
    *,
    candidate: int = 101,
    seconds: int = 120,
    absent: tuple[int, int] | None = (40, 52),
    fps: int = 10,
) -> Iterator[dict[str, Any]]:
    """A one-candidate call in fake-codec frames: a face, then (optionally) no face, then a face."""
    from r1_watch.testing import face_spec, fake_video_payload, silence_pcm, tone_pcm

    yield participant_event(bot_id, "join", candidate, start_ms)
    step = 1000 // fps
    for i in range(seconds * fps):
        t = start_ms + i * step
        sec = i / fps
        gone = absent is not None and absent[0] <= sec < absent[1]
        speaking = int(sec) % 20 < 12
        lips = 0.14 if speaking and i % 2 else 0.02  # an honest speaker's mouth moves
        faces = [] if gone else [face_spec(lip_open=lips)]
        yield video_message(bot_id, candidate, t, fake_video_payload(faces=faces, key=(i % (fps * 2) == 0)))
        yield audio_message(bot_id, candidate, t, tone_pcm(step) if speaking else silence_pcm(step))
    yield participant_event(bot_id, "leave", candidate, start_ms + seconds * 1000)


def read_folder(folder: str) -> Iterator[dict[str, Any]]:
    path = Path(folder) / "messages.jsonl"
    with path.open("r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line:
                yield json.loads(line)


def message_time_ms(msg: Mapping[str, Any]) -> int | None:
    from r1_watch.contracts import parse_iso_ms

    try:
        return parse_iso_ms(msg["data"]["data"]["timestamp"]["absolute"])
    except (KeyError, TypeError):
        return None


async def stream(url: str, headers: Mapping[str, str], messages: Iterable[Mapping[str, Any]], *, pace: bool = False) -> int:
    """Connect, send every message (in real time with ``pace``), close normally. Returns the count."""
    import aiohttp

    sent = 0
    first_media: int | None = None
    first_wall = time.monotonic()
    async with aiohttp.ClientSession() as session:
        async with session.ws_connect(url, headers=dict(headers), max_msg_size=8 * 1024 * 1024) as ws:
            for msg in messages:
                if pace:
                    t = message_time_ms(msg)
                    if t is not None:
                        if first_media is None:
                            first_media = t
                        wait = (t - first_media) / 1000 - (time.monotonic() - first_wall)
                        if wait > 0:
                            await asyncio.sleep(wait)
                await ws.send_str(json.dumps(msg, separators=(",", ":")))
                sent += 1
            await ws.close()
    return sent


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--url", required=True)
    parser.add_argument("--secret-env", required=True, help="name of the env var holding a TEST whsec_ secret")
    parser.add_argument("--bot-id", default="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--folder")
    group.add_argument("--synthetic", action="store_true")
    parser.add_argument("--pace", action="store_true")
    args = parser.parse_args(argv)
    secret_text = os.environ.get(args.secret_env, "")
    if not secret_text:
        print("missing test secret", file=sys.stderr)
        return 2
    headers = signed_headers(secret_text)
    messages: Iterable[Mapping[str, Any]]
    if args.synthetic:
        messages = synthetic_call(args.bot_id, int(time.time() * 1000))
    else:
        messages = read_folder(args.folder)
    sent = asyncio.run(stream(args.url, headers, messages, pace=args.pace))
    print(json.dumps({"sent": sent}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
