"""Evaluation capture: staff-trial calls only (design 12.1, MUST 6).

Only when bind says ``capture: true`` (the API sets it for ``staff_trial`` bookings, never for a
real candidate) the watcher ALSO keeps what its analysis saw, so the same call can be replayed later
through any engine configuration (``tools/replay.py``) and scored (``tools/score.py``):

    <root>/<YYYYMMDD>-<sha256(booking_id)[:12]>-e<epoch>/
        bind.json                        the bind answer's rules (replay needs them); no id in clear:
                                         the booking's hash as ``booking_key``, placeholder ids
        meta.json                        {"created_s": <unix seconds>, "staff_trial": true}
        frames/p<participant_id>/<abs_ms>.jpg   every frame the face analysis was given, whole, at
                                         the source resolution (JPEG quality 90)
        audio/<p<participant_id>|bot>.pcm   16 kHz S16LE as received, per participant
        audio/<...>.idx                  20-byte records: abs_ms (int64), offset (int64), bytes (uint32)
        events.jsonl                     participant join / leave / screen-share events

THESE ARE RECORDINGS OF STAFF (faces and voices). They are never uploaded by the watcher, never
logged, and are deleted by a sweeper ``days`` (30) after they were made, at start and on every idle
tick. Caps: ``call_bytes`` per call, ``total_bytes`` over the folder, and a free-disk floor; past a
cap the call's evaluation capture stops (what was written stays). Delete one call's folder, or the
whole root, to remove it at once (README "Evaluation capture").

``JpegDecoder`` and ``RgbImage`` let ``tools/replay.py`` feed these frames back through the real
pipeline (a frame message's payload is the JPEG instead of H.264).
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import secrets
import shutil
import struct
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Any

import numpy as np

from .contracts import BindInfo, iso_ms
from .media import DecodedFrame

AUDIO_RECORD = struct.Struct("<qqI")
JPEG_QUALITY = 90
DAY_S = 24 * 3600


#: ``bind.json`` keeps no id in clear (like the capture layout): these stand in for them. The replay
#: (``tools/replay.py``) reads the file back with ``parse_bind`` and rebuilds the messages with the
#: same placeholder bot id, so nothing it needs is lost.
PLACEHOLDER_BOOKING_ID = "00000000-0000-4000-8000-000000000000"
PLACEHOLDER_BOT_ID = "00000000-0000-4000-8000-0000000000b0"


def bind_json(bind: BindInfo) -> dict[str, Any]:
    """The bind answer again (``parse_bind`` reads it back), rules as their effective values. The
    booking appears only as its hash (``booking_key``, the folder name's); its bot, attempt and round
    ids not at all."""
    return {
        "booking_id": PLACEHOLDER_BOOKING_ID,
        "booking_key": EvalStore.booking_key(bind.booking_id),
        "epoch": bind.epoch,
        "recall_bot_id": PLACEHOLDER_BOT_ID,
        "bot_participant_id": bind.bot_participant_id,
        "session_id": None,
        "round_id": None,
        "mode": bind.mode,
        "video": bind.video,
        "capture": bind.capture,
        "postcall": bind.postcall,
        "ruleset_version": bind.ruleset_version,
        "rules": {
            k: {"enabled": v.enabled, "engine": v.engine, "action": v.action, "thresholds": dict(v.thresholds)}
            for k, v in bind.rules.items()
        },
        "candidate_map": [
            {"participant_id": r.participant_id, "role": r.role, "decided_by": r.decided_by, "at": iso_ms(r.at_ms)}
            for r in bind.candidate_map
        ],
    }


class EvalWriter:
    """One call's evaluation capture (used by the call's worker thread)."""

    def __init__(self, store: EvalStore, path: str, encode: Callable[[DecodedFrame], bytes | None]) -> None:
        self.store = store
        self.path = path
        self._encode = encode
        self.bytes = 0
        self.frames = 0
        self.capped = False
        self.closed = False
        self._audio: dict[str, tuple[Any, Any, int]] = {}

    def _reserve(self, n: int) -> bool:
        if self.closed or self.capped:
            return False
        if not self.store.reserve(self, n):
            self.capped = True
            self.close()
            return False
        self.bytes += n
        return True

    def frame(self, pid: int, frame: DecodedFrame) -> None:
        if self.closed or self.capped:
            return
        jpeg = self._encode(frame)  # outside the lock: the slow part
        if not jpeg:
            return
        # The erased check (in ``_reserve``), the folder and the write happen under the store's I/O
        # lock, which ``erase`` holds while it deletes: an erase can never be followed by a write that
        # brings the folder back (review LOW: the erase / frame-write race).
        with self.store.io_lock:
            if not self._reserve(len(jpeg)):
                return
            folder = os.path.join(self.path, "frames", f"p{int(pid)}")
            try:
                os.makedirs(folder, exist_ok=True)
                with open(os.path.join(folder, f"{int(frame.t_ms)}.jpg"), "wb") as fh:
                    fh.write(jpeg)
                self.frames += 1
            except OSError:
                pass

    def audio(self, track: str, t_ms: int, pcm: bytes) -> None:
        if self.closed or self.capped or not pcm:
            return
        with self.store.io_lock:
            self._audio_locked(track, t_ms, pcm)

    def _audio_locked(self, track: str, t_ms: int, pcm: bytes) -> None:
        if not self._reserve(len(pcm) + AUDIO_RECORD.size):
            return
        entry = self._audio.get(track)
        try:
            if entry is None:
                if len(self._audio) >= 16:
                    return
                folder = os.path.join(self.path, "audio")
                os.makedirs(folder, exist_ok=True)
                data = open(os.path.join(folder, track + ".pcm"), "ab")  # noqa: SIM115
                index = open(os.path.join(folder, track + ".idx"), "ab")  # noqa: SIM115
                entry = (data, index, 0)
            data, index, offset = entry
            data.write(pcm)
            index.write(AUDIO_RECORD.pack(int(t_ms), offset, len(pcm)))
            self._audio[track] = (data, index, offset + len(pcm))
        except OSError:
            pass

    def event(self, event: str, pid: int | None, is_host: object, is_bot: object, t_ms: int) -> None:
        row = {
            "event": event,
            "p": pid,
            "is_host": is_host if isinstance(is_host, bool) else None,
            "is_bot": is_bot if isinstance(is_bot, bool) else None,
            "t": int(t_ms),
        }
        line = json.dumps(row, separators=(",", ":")) + "\n"
        with self.store.io_lock:
            if not self._reserve(len(line)):
                return
            try:
                with open(os.path.join(self.path, "events.jsonl"), "a", encoding="utf-8", newline="\n") as fh:
                    fh.write(line)
            except OSError:
                pass

    def close(self) -> None:
        with self.store.io_lock:
            if self.closed:
                return
            self.closed = True
            for data, index, _off in self._audio.values():
                for fh in (data, index):
                    try:
                        fh.close()
                    except OSError:
                        pass
            self._audio.clear()
            self.store.forget(self)


def jpeg_encoder(quality: int = JPEG_QUALITY) -> Callable[[DecodedFrame], bytes | None]:
    def encode(frame: DecodedFrame) -> bytes | None:
        from PIL import Image

        try:
            rgb, _ = frame.image.to_rgb(max(frame.width, frame.height))
            buf = io.BytesIO()
            Image.fromarray(np.asarray(rgb, dtype=np.uint8)).save(buf, format="JPEG", quality=quality)
            return buf.getvalue()
        except Exception:  # noqa: BLE001
            return None

    return encode


#: an erased call's folder is renamed to this prefix + a random hex under the store lock and deleted
#: after the lock is released; one a crash left behind is removed by the sweeper (never a call's folder)
TOMBSTONE_PREFIX = ".erased."


def is_tombstone(path: str) -> bool:
    return os.path.basename(path).startswith(TOMBSTONE_PREFIX)


def _folder_key(path: str) -> str | None:
    """The booking key of an evaluation folder name ``<YYYYMMDD>-<key>-e<epoch>``."""
    if is_tombstone(path):
        return None
    parts = os.path.basename(path).split("-")
    return parts[1] if len(parts) == 3 else None


class EvalStore:
    def __init__(
        self,
        root: str,
        *,
        call_bytes: int,
        total_bytes: int,
        days: int = 30,
        min_free_bytes: int = 1024 * 1024 * 1024,
        wall: Callable[[], float] = time.time,
        free_bytes: Callable[[str], int] | None = None,
        encode: Callable[[DecodedFrame], bytes | None] | None = None,
    ) -> None:
        self.root = root
        self.call_bytes = call_bytes
        self.total_bytes = total_bytes
        self.max_age_s = days * DAY_S
        self.min_free = min_free_bytes
        self._wall = wall
        self._free = free_bytes or (lambda p: shutil.disk_usage(p).free)
        self._encode = encode or jpeg_encoder()
        self._lock = threading.Lock()
        #: held around every writer's erased check + folder + write, and by ``erase`` while it closes
        #: the booking's writers and deletes (lock order: ``io_lock`` before ``_lock``)
        self.io_lock = threading.RLock()
        #: the open writers, so an erase can close their audio files before it deletes
        self._writers: set[EvalWriter] = set()
        #: M9: bookings the API erased (hashed like the folder names): no writer reserves again
        self._erased: set[str] = set()
        os.makedirs(root, mode=0o700, exist_ok=True)
        self._used = self._measure()

    @staticmethod
    def booking_key(booking_id: str) -> str:
        return hashlib.sha256(booking_id.encode()).hexdigest()[:12]

    def erase(self, booking_id: str) -> int:
        """M9: an ``erased`` answer: stop the booking's writers and delete its folders (every epoch,
        every day). Idempotent. Returns how many folders were removed.

        Under the store's I/O lock: mark the booking erased, close its writers and RENAME each folder
        to a tombstone (instant). The delete itself (up to a call's 1.5 GB) runs after the lock is
        released, so other calls' writes never wait for it. A rename that fails (on Windows a file in
        the folder still open elsewhere) deletes in place under the lock, as before."""
        key = self.booking_key(booking_id)
        removed = 0
        stones: list[str] = []
        with self.io_lock:  # no writer is between its erased check and its write while this runs
            with self._lock:
                self._erased.add(key)
            for writer in [w for w in self._writers if _folder_key(w.path) == key]:
                writer.close()  # its audio files: an open file cannot be renamed or deleted everywhere
            try:
                names = os.listdir(self.root)
            except OSError:
                return 0
            for name in names:
                if _folder_key(name) != key:
                    continue
                path = os.path.join(self.root, name)
                stone = os.path.join(self.root, TOMBSTONE_PREFIX + secrets.token_hex(8))
                try:
                    os.rename(path, stone)
                    stones.append(stone)
                except OSError:
                    shutil.rmtree(path, ignore_errors=True)
                removed += 1
        for stone in stones:  # outside the lock; what a failure leaves is swept later
            shutil.rmtree(stone, ignore_errors=True)
        used = self._measure()  # task B4: the walk runs outside the lock every frame's reserve takes
        with self._lock:
            self._used = used
        return removed

    def _measure(self) -> int:
        total = 0
        for dirpath, dirs, files in os.walk(self.root):
            if dirpath == self.root:
                dirs[:] = [d for d in dirs if not is_tombstone(d)]  # being deleted: not a call's folder
            for name in files:
                try:
                    total += os.path.getsize(os.path.join(dirpath, name))
                except OSError:
                    pass
        return total

    def open(self, bind: BindInfo) -> EvalWriter | None:
        """A writer for a staff-trial call (``capture: true``), else None."""
        if not bind.capture:
            return None
        key = self.booking_key(bind.booking_id)
        day = time.strftime("%Y%m%d", time.gmtime(self._wall()))
        name = f"{day}-{key}-e{int(bind.epoch)}"
        path = os.path.join(self.root, name)
        with self.io_lock:
            with self._lock:
                if key in self._erased:
                    return None
            try:
                os.makedirs(path, mode=0o700, exist_ok=True)
                with open(os.path.join(path, "bind.json"), "w", encoding="utf-8") as fh:
                    json.dump(bind_json(bind), fh)
                meta = os.path.join(path, "meta.json")
                if not os.path.exists(meta):
                    with open(meta, "w", encoding="utf-8") as fh:
                        json.dump({"created_s": int(self._wall()), "staff_trial": True}, fh)
            except OSError:
                return None
            writer = EvalWriter(self, path, self._encode)
            self._writers.add(writer)
            return writer

    def forget(self, writer: EvalWriter) -> None:
        """A writer closed (called under ``io_lock``)."""
        self._writers.discard(writer)

    def reserve(self, writer: EvalWriter, n: int) -> bool:
        with self._lock:
            if _folder_key(writer.path) in self._erased:
                return False
            if writer.bytes + n > self.call_bytes or self._used + n > self.total_bytes:
                return False
            if self._free(self.root) - n < self.min_free:
                return False
            self._used += n
            return True

    def _created_s(self, path: str) -> float:
        try:
            with open(os.path.join(path, "meta.json"), encoding="utf-8") as fh:
                return float(json.load(fh)["created_s"])
        except (OSError, ValueError, KeyError, TypeError):
            try:
                return os.path.getmtime(path)
            except OSError:
                return 0.0

    def sweep(self) -> int:
        """Delete every evaluation folder older than ``days``. Returns how many were removed."""
        now = self._wall()
        removed = 0
        try:
            names = os.listdir(self.root)
        except OSError:
            return 0
        for name in names:
            path = os.path.join(self.root, name)
            if is_tombstone(name):  # an erase's delete a crash interrupted: whatever its age
                shutil.rmtree(path, ignore_errors=True)
                removed += 1
                continue
            age = now - self._created_s(path)
            if age >= self.max_age_s:
                if os.path.isdir(path):
                    shutil.rmtree(path, ignore_errors=True)
                else:
                    try:
                        os.remove(path)
                    except OSError:
                        continue
                removed += 1
        used = self._measure()  # task B4: the walk runs outside the lock every frame's reserve takes
        with self._lock:
            self._used = used
        return removed


# ── reading it back (tools/replay.py) ───────────────────────────────────────


class RgbImage:
    """A decoded picture held as an RGB array (frames of an evaluation folder)."""

    def __init__(self, rgb: np.ndarray) -> None:
        self._rgb = rgb

    def to_rgb(self, max_side: int) -> tuple[Any, float]:
        from PIL import Image

        h, w = self._rgb.shape[:2]
        scale = min(1.0, max_side / max(w, h))
        if scale >= 1.0:
            return self._rgb, 1.0
        img = Image.fromarray(self._rgb).resize((max(2, int(w * scale)), max(2, int(h * scale))), Image.BILINEAR)
        return np.asarray(img), scale

    def crop_rgb(self, box: tuple[int, int, int, int], max_side: int) -> tuple[Any, float]:
        from PIL import Image

        x0, y0, x1, y1 = box
        crop = self._rgb[max(0, y0) : max(0, y1), max(0, x0) : max(0, x1)]
        ch, cw = crop.shape[:2]
        if cw < 2 or ch < 2:
            return crop, 1.0
        scale = min(1.0, max_side / max(cw, ch))
        if scale < 1.0:
            crop = np.asarray(Image.fromarray(crop).resize((max(2, int(cw * scale)), max(2, int(ch * scale))), Image.BILINEAR))
        return crop, scale


class JpegDecoder:
    """The ``VideoDecoder`` for an evaluation folder's frames: one JPEG in, one frame out."""

    def __init__(self) -> None:
        self.errors = 0
        self.waiting_key = 0

    def resync(self) -> None:
        return None

    def decode(self, data: bytes, t_ms: int) -> list[DecodedFrame]:
        from PIL import Image

        try:
            rgb = np.asarray(Image.open(io.BytesIO(data)).convert("RGB"))
        except Exception:  # noqa: BLE001
            self.errors += 1
            return []
        return [DecodedFrame(t_ms, rgb.shape[1], rgb.shape[0], True, RgbImage(rgb))]


@dataclass(frozen=True)
class _Item:
    t: int
    order: int
    msg: dict[str, Any]


def folder_messages(folder: str, bot_id: str) -> Iterator[dict[str, Any]]:
    """An evaluation folder as Recall-shaped messages in time order (frames carry JPEG payloads)."""
    import heapq

    def env(event: str, inner: dict[str, Any]) -> dict[str, Any]:
        return {"event": event, "data": {"data": inner, "bot": {"id": bot_id}}}

    def ts(t: int) -> dict[str, str]:
        return {"absolute": iso_ms(t)}

    hosts: dict[int, bool | None] = {}
    rows: list[tuple[int, int, dict[str, Any]]] = []
    events_path = os.path.join(folder, "events.jsonl")
    if os.path.isfile(events_path):
        with open(events_path, encoding="utf-8") as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if isinstance(r.get("p"), int) and isinstance(r.get("is_host"), bool):
                    hosts.setdefault(r["p"], r["is_host"])
                participant = {"id": r.get("p"), "is_host": r.get("is_host"), "is_bot": r.get("is_bot")}
                rows.append((int(r["t"]), 0, env(str(r["event"]), {"participant": participant, "timestamp": ts(int(r["t"]))})))

    def video() -> Iterator[tuple[int, int, dict[str, Any]]]:
        base = os.path.join(folder, "frames")
        if not os.path.isdir(base):
            return
        files: list[tuple[int, int, str]] = []
        for sub in os.listdir(base):
            if not sub.startswith("p") or not sub[1:].isdigit():
                continue
            for name in os.listdir(os.path.join(base, sub)):
                if name.endswith(".jpg") and name[:-4].lstrip("-").isdigit():
                    files.append((int(name[:-4]), int(sub[1:]), os.path.join(base, sub, name)))
        for t, pid, path in sorted(files):
            with open(path, "rb") as fh:
                data = fh.read()
            inner = {
                "participant": {"id": pid, "is_host": hosts.get(pid, False)},
                "timestamp": ts(t),
                "type": "webcam",
                "buffer": base64.b64encode(data).decode(),
            }
            yield t, 2, env("video_separate_h264.data", inner)

    def audio() -> Iterator[tuple[int, int, dict[str, Any]]]:
        base = os.path.join(folder, "audio")
        if not os.path.isdir(base):
            return
        streams = []
        for name in sorted(os.listdir(base)):
            if not name.endswith(".idx"):
                continue
            track = name[:-4]
            pid: int | None
            if track == "bot":
                with open(os.path.join(folder, "bind.json"), encoding="utf-8") as fh:
                    pid = json.load(fh).get("bot_participant_id")
            elif track.startswith("p") and track[1:].isdigit():
                pid = int(track[1:])
            else:
                continue
            streams.append(_audio_track(os.path.join(base, track), pid, hosts, env, ts))
        yield from heapq.merge(*streams, key=lambda x: (x[0], x[1]))

    merged = heapq.merge(sorted(rows, key=lambda x: (x[0], x[1])), audio(), video(), key=lambda x: (x[0], x[1]))
    for _t, _o, msg in merged:
        yield msg


def _audio_track(
    stem: str, pid: int | None, hosts: dict[int, bool | None], env: Callable[..., dict[str, Any]], ts: Callable[[int], dict[str, str]]
) -> Iterator[tuple[int, int, dict[str, Any]]]:
    with open(stem + ".idx", "rb") as fh:
        raw = fh.read()
    records = [AUDIO_RECORD.unpack_from(raw, i) for i in range(0, len(raw) - AUDIO_RECORD.size + 1, AUDIO_RECORD.size)]
    with open(stem + ".pcm", "rb") as data:
        for t, off, size in records:
            data.seek(off)
            pcm = data.read(size)
            inner = {
                "participant": {"id": pid, "is_host": hosts.get(pid, False) if pid is not None else None},
                "timestamp": ts(t),
                "buffer": base64.b64encode(pcm).decode(),
            }
            yield t, 1, env("audio_separate_raw.data", inner)
