"""Temporary capture of the candidate's own H.264 (design 1.3 "Multi-person handling", MUST 7).

During every watched call with ``video: true`` the watcher keeps a STREAM COPY (no re-encode) of the
webcam and screen-share packets of the candidate (and of any provisional id, who may turn out to be
the candidate) on local disk, so a later compose job (task B3) can build a candidate-only file when
another person was in the call. Nothing here is ever uploaded.

Layout (no booking id, name or biometric data on disk)::

    <root>/<sha256(booking_id)[:32]>/meta.json            {"created_ms": <int>, "v": 1}
    <root>/<...>/p<participant_id>-<webcam|screenshare>.h264   Annex-B access units, as received
    <root>/<...>/p<participant_id>-<webcam|screenshare>.idx    20-byte records: abs_ms (int64),
                                                               offset (int64), size (uint32)

Each stream starts at its first IDR access unit and restarts at the next IDR after a gap (dropped
packets under backpressure), so every byte range between index records decodes on its own.

Caps: ``per_call_bytes`` per booking and ``total_bytes`` over the whole store (and a floor of free
disk). Past a cap the call's capture stops (``capped``); what was written stays. Deletion:
``delete(booking_id)`` (route ``POST /v1/capture/delete``) removes the booking's folder at once and
stops further writes for that booking. A sweeper (``sweep``) deletes every capture older than 24 h,
plus any stray file, at start and on every idle tick.

Fly machines' root disks are ephemeral: a stop, a restart or a deploy wipes every capture. The
watcher therefore does not idle-exit while an undecided capture is younger than ``hold_s`` (default
3 h, enough for the recording lane to decide); past that, or on a forced stop, the capture is lost
and the compose job falls back to Recall's 360p separate MP4 (design 1.3 "Last resort").
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import struct
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field

from .media import h264_has_idr

RECORD = struct.Struct("<qqI")
MAX_AGE_S = 24 * 3600
DEFAULT_CALL_BYTES = 768 * 1024 * 1024
DEFAULT_TOTAL_BYTES = 4 * 1024 * 1024 * 1024
DEFAULT_MIN_FREE_BYTES = 1024 * 1024 * 1024
DEFAULT_HOLD_S = 3 * 3600
KINDS = ("webcam", "screenshare")


def folder_name(booking_id: str) -> str:
    return hashlib.sha256(booking_id.encode()).hexdigest()[:32]


@dataclass
class _StreamFile:
    data: object
    index: object
    offset: int = 0
    need_key: bool = True


@dataclass
class CallCapture:
    """The writer of one booking's capture (used by one call's worker thread)."""

    store: CaptureStore
    booking_id: str
    path: str
    streams: dict[tuple[int, str], _StreamFile] = field(default_factory=dict)
    bytes: int = 0
    packets: int = 0
    capped: bool = False
    closed: bool = False
    write_errors: int = 0
    #: decides whether an access unit can start a stream (an IDR); a fake codec passes its own
    is_key: Callable[[bytes], bool] = h264_has_idr

    def write(self, pid: int, kind: str, t_ms: int, data: bytes) -> None:
        if self.closed or self.capped or kind not in KINDS or not data:
            return
        key = (pid, kind)
        stream = self.streams.get(key)
        if stream is None:
            if not self.is_key(data):
                return
            if not self.store.reserve(self, 0):
                return
            try:
                base = os.path.join(self.path, f"p{int(pid)}-{kind}")
                stream = _StreamFile(open(base + ".h264", "ab"), open(base + ".idx", "ab"))  # noqa: SIM115
                stream.offset = os.path.getsize(base + ".h264")  # a reconnect appends to the same file
            except OSError:
                self.write_errors += 1
                return
            self.streams[key] = stream
        if stream.need_key:
            if not self.is_key(data):
                return
            stream.need_key = False
        if not self.store.reserve(self, len(data) + RECORD.size):
            self.capped = True
            self.close()
            return
        try:
            stream.data.write(data)  # type: ignore[attr-defined]
            stream.index.write(RECORD.pack(int(t_ms), stream.offset, len(data)))  # type: ignore[attr-defined]
        except OSError:
            self.write_errors += 1
            stream.need_key = True
            return
        stream.offset += len(data)
        self.bytes += len(data) + RECORD.size
        self.packets += 1

    def gap(self, pid: int, kind: str) -> None:
        """Packets were dropped: the stream resumes at its next IDR."""
        stream = self.streams.get((pid, kind))
        if stream is not None:
            stream.need_key = True

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        for stream in self.streams.values():
            for fh in (stream.data, stream.index):
                try:
                    fh.flush()  # type: ignore[attr-defined]
                    fh.close()  # type: ignore[attr-defined]
                except OSError:
                    pass
        self.store.closed(self)


class CaptureStore:
    """All captures on this machine: caps, deletion and the 24 h sweeper. Thread-safe."""

    def __init__(
        self,
        root: str,
        *,
        per_call_bytes: int = DEFAULT_CALL_BYTES,
        total_bytes: int = DEFAULT_TOTAL_BYTES,
        min_free_bytes: int = DEFAULT_MIN_FREE_BYTES,
        hold_s: float = DEFAULT_HOLD_S,
        wall: Callable[[], float] = time.time,
        free_bytes: Callable[[str], int] | None = None,
    ) -> None:
        self.root = root
        self.per_call = per_call_bytes
        self.total = total_bytes
        self.min_free = min_free_bytes
        self.hold_s = hold_s
        self._wall = wall
        self._free = free_bytes or (lambda p: shutil.disk_usage(p).free)
        self._lock = threading.Lock()
        self._open: dict[str, CallCapture] = {}
        self._deleted: set[str] = set()
        self._used = 0
        os.makedirs(root, mode=0o700, exist_ok=True)
        self._used = self._measure()

    def _measure(self) -> int:
        total = 0
        for dirpath, _dirs, files in os.walk(self.root):
            for name in files:
                try:
                    total += os.path.getsize(os.path.join(dirpath, name))
                except OSError:
                    pass
        return total

    def open(self, booking_id: str, is_key: Callable[[bytes], bool] = h264_has_idr) -> CallCapture | None:
        name = folder_name(booking_id)
        path = os.path.join(self.root, name)
        with self._lock:
            self._deleted.discard(name)
            old = self._open.get(name)
            if old is not None:
                old.close()
            try:
                os.makedirs(path, mode=0o700, exist_ok=True)
                meta = os.path.join(path, "meta.json")
                if not os.path.exists(meta):
                    with open(meta, "w", encoding="utf-8") as fh:
                        json.dump({"created_ms": int(self._wall() * 1000), "v": 1}, fh)
            except OSError:
                return None
            cap = CallCapture(self, booking_id, path, is_key=is_key)
            self._open[name] = cap
            return cap

    def reserve(self, cap: CallCapture, n: int) -> bool:
        with self._lock:
            if cap.closed or folder_name(cap.booking_id) in self._deleted:
                return False
            if cap.bytes + n > self.per_call or self._used + n > self.total:
                return False
            if n and self._free(self.root) - n < self.min_free:
                return False
            self._used += n
            return True

    def closed(self, cap: CallCapture) -> None:
        with self._lock:
            name = folder_name(cap.booking_id)
            if self._open.get(name) is cap:
                del self._open[name]

    def delete(self, booking_id: str) -> bool:
        """Delete one booking's capture (idempotent). True when something was there."""
        name = folder_name(booking_id)
        with self._lock:
            cap = self._open.pop(name, None)
            self._deleted.add(name)
        if cap is not None:
            cap.close()
        path = os.path.join(self.root, name)
        existed = os.path.isdir(path)
        if existed:
            shutil.rmtree(path, ignore_errors=True)
        with self._lock:
            self._used = self._measure()
        return existed

    def _created_s(self, path: str) -> float:
        try:
            with open(os.path.join(path, "meta.json"), encoding="utf-8") as fh:
                return float(json.load(fh)["created_ms"]) / 1000
        except (OSError, ValueError, KeyError, TypeError):
            try:
                return os.path.getmtime(path)
            except OSError:
                return 0.0

    def sweep(self) -> int:
        """Delete captures older than 24 h and stray files. Returns how many entries were removed."""
        now = self._wall()
        removed = 0
        try:
            entries = os.listdir(self.root)
        except OSError:
            return 0
        for name in entries:
            path = os.path.join(self.root, name)
            with self._lock:
                is_open = name in self._open
            if os.path.isdir(path):
                if not is_open and now - self._created_s(path) >= MAX_AGE_S:
                    shutil.rmtree(path, ignore_errors=True)
                    removed += 1
            else:
                try:
                    if now - os.path.getmtime(path) >= MAX_AGE_S or not name.startswith("."):
                        os.remove(path)
                        removed += 1
                except OSError:
                    pass
        with self._lock:
            self._used = self._measure()
        return removed

    def undecided(self) -> int:
        """Captures on disk that are younger than the hold time (the lane has not decided yet)."""
        now = self._wall()
        count = 0
        try:
            entries = os.listdir(self.root)
        except OSError:
            return 0
        for name in entries:
            path = os.path.join(self.root, name)
            if os.path.isdir(path) and now - self._created_s(path) < self.hold_s:
                count += 1
        return count

    @property
    def used_bytes(self) -> int:
        return self._used
