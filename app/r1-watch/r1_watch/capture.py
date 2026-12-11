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
    <root>/<...>/<p<participant_id>|bot>.nrg   16-byte records per audio chunk: abs_ms (int64),
                                               samples (uint32), mean square (float32); an energy
                                               envelope only (no audio), used to MEASURE the clock
                                               offset of the stored file and the worker's audio
                                               (design 1.7)
    <root>/<...>/roles.jsonl       {"p": <participant_id>, "role": "<role>", "t": <abs_ms>} per map
                                   write, so a compose job keeps only the candidate's streams
    <root>/<...>/sessions.jsonl    {"from": <abs_ms>, "to": <abs_ms>} per socket that wrote here

Each stream starts at its first IDR access unit and restarts at the next IDR after a gap (dropped
packets under backpressure), so every byte range between index records decodes on its own.

Caps: ``per_call_bytes`` per booking and ``total_bytes`` over the whole store (and a floor of free
disk). Past a cap the call's capture stops (``capped``); what was written stays. Deletion:
``delete(booking_id)`` (route ``POST /v1/capture/delete``) removes the booking's folder at once and
stops further writes for that booking. A sweeper (``sweep``) deletes every capture older than 24 h,
plus any stray file, at start and on every idle tick.

Fly machines' root disks are ephemeral: a stop, a restart or a deploy wipes every capture. The
watcher therefore does not idle-exit while a capture is UNDECIDED (task B4, M9: tied to what the API
does, not to a fixed 3 h for every call):
- after the call's socket closes, the API has ``ask_window_s`` (30 min) to show it is deciding: a
  ``GET /v1/capture/<booking_id>`` that finds the capture, or a job reading it;
- once asked, the capture holds the machine until ``hold_s`` (3 h) after it was created, or until the
  API composes (the capture is deleted after a successful upload) or deletes it;
- when the API never asks (its recording lane is off, or it failed), the capture stops holding the
  machine ``ask_window_s`` after the call, the machine idle-exits and the capture is lost with it
  (compose then falls back to Recall's 360p separate MP4, design 1.3 "Last resort").
An ``erased`` answer from the API deletes the booking's capture at once (``delete``).
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import struct
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field

from .media import h264_has_idr

RECORD = struct.Struct("<qqI")
ENERGY = struct.Struct("<qIf")
MAX_AGE_S = 24 * 3600
DEFAULT_CALL_BYTES = 768 * 1024 * 1024
DEFAULT_TOTAL_BYTES = 4 * 1024 * 1024 * 1024
DEFAULT_MIN_FREE_BYTES = 1024 * 1024 * 1024
DEFAULT_HOLD_S = 3 * 3600
DEFAULT_ASK_WINDOW_S = 30 * 60
KINDS = ("webcam", "screenshare")


def folder_name(booking_id: str) -> str:
    return hashlib.sha256(booking_id.encode()).hexdigest()[:32]


def _mean_square(pcm_s16le: bytes) -> tuple[int, float]:
    import numpy as np

    n = len(pcm_s16le) // 2
    if n == 0:
        return 0, 0.0
    x = np.frombuffer(pcm_s16le[: n * 2], dtype="<i2").astype(np.float32) / 32768.0
    return n, float(np.mean(x * x))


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
    energy_files: dict[str, object] = field(default_factory=dict)
    first_t: int | None = None
    last_t: int | None = None
    #: serialises the call's worker thread (writes) against a close from another thread (a newer
    #: socket for the same booking, a capture delete, an erased answer). Lock order: this lock, then
    #: the store's; the store never calls into a capture while it holds its own lock.
    _io: threading.RLock = field(default_factory=threading.RLock, repr=False)

    def mark(self, t_ms: int) -> None:
        """Media time seen by this socket (the session span written at close)."""
        if self.closed:
            return
        if self.first_t is None or t_ms < self.first_t:
            self.first_t = int(t_ms)
        if self.last_t is None or t_ms > self.last_t:
            self.last_t = int(t_ms)

    def role(self, pid: int, role: str, t_ms: int) -> None:
        """A candidate-map write: compose keeps only the streams of the candidate's ids."""
        if role not in ("candidate", "other", "host", "provisional"):
            return
        line = json.dumps({"p": int(pid), "role": role, "t": int(t_ms)}, separators=(",", ":")) + "\n"
        with self._io:
            if self.closed or not self.store.reserve(self, len(line)):
                return
            try:
                with open(os.path.join(self.path, "roles.jsonl"), "a", encoding="utf-8", newline="\n") as fh:
                    fh.write(line)
                self.bytes += len(line)
            except (OSError, ValueError):
                self.write_errors += 1

    def energy(self, track: str, t_ms: int, pcm_s16le: bytes) -> None:
        """One audio chunk's energy (``track`` = ``p<id>`` or ``bot``); never the samples."""
        if self.closed or self.capped:
            return
        n, ms = _mean_square(pcm_s16le)
        if n == 0:
            return
        with self._io:
            self._energy_locked(track, t_ms, n, ms)

    def _energy_locked(self, track: str, t_ms: int, n: int, ms: float) -> None:
        if self.closed or self.capped:
            return
        fh = self.energy_files.get(track)
        if fh is None:
            if len(self.energy_files) >= 16 or not (track == "bot" or (track.startswith("p") and track[1:].isdigit())):
                return
            try:
                fh = open(os.path.join(self.path, track + ".nrg"), "ab")  # noqa: SIM115
            except OSError:
                self.write_errors += 1
                return
            self.energy_files[track] = fh
        if not self.store.reserve(self, ENERGY.size):
            self.capped = True
            self.close()
            return
        try:
            fh.write(ENERGY.pack(int(t_ms), n, ms))  # type: ignore[attr-defined]
            self.bytes += ENERGY.size
        except (OSError, ValueError):
            self.write_errors += 1

    def write(self, pid: int, kind: str, t_ms: int, data: bytes) -> None:
        if self.closed or self.capped or kind not in KINDS or not data:
            return
        with self._io:
            self._write_locked(pid, kind, t_ms, data)

    def _write_locked(self, pid: int, kind: str, t_ms: int, data: bytes) -> None:
        if self.closed or self.capped:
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
        except (OSError, ValueError):
            self.write_errors += 1
            stream.need_key = True
            return
        stream.offset += len(data)
        self.bytes += len(data) + RECORD.size
        self.packets += 1

    def gap(self, pid: int, kind: str) -> None:
        """Packets were dropped: the stream resumes at its next IDR."""
        with self._io:
            stream = self.streams.get((pid, kind))
            if stream is not None:
                stream.need_key = True

    def close(self) -> None:
        """Flush and close every file (idempotent; safe from any thread)."""
        with self._io:
            if self.closed:
                return
            self.closed = True
            self._close_files()
        self.store.closed(self)

    def _close_files(self) -> None:
        handles = [h for stream in self.streams.values() for h in (stream.data, stream.index)]
        handles += list(self.energy_files.values())
        for fh in handles:
            try:
                fh.flush()  # type: ignore[attr-defined]
                fh.close()  # type: ignore[attr-defined]
            except OSError:
                pass
        if self.first_t is not None and self.last_t is not None and not self.store.is_deleted(self.booking_id):
            try:
                with open(os.path.join(self.path, "sessions.jsonl"), "a", encoding="utf-8", newline="\n") as fh:
                    fh.write(json.dumps({"from": self.first_t, "to": self.last_t}, separators=(",", ":")) + "\n")
            except OSError:
                pass


#: contracts v1.5 R23: every field is present in every answer (the route adds ``machine``)
NOT_HELD: dict[str, object] = {"held": False, "live": False, "webcam_s": 0, "share_s": 0, "complete": False}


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
        ask_window_s: float = DEFAULT_ASK_WINDOW_S,
        wall: Callable[[], float] = time.time,
        free_bytes: Callable[[str], int] | None = None,
    ) -> None:
        self.root = root
        self.per_call = per_call_bytes
        self.total = total_bytes
        self.min_free = min_free_bytes
        self.hold_s = hold_s
        self.ask_window_s = ask_window_s
        #: M9: when each capture's writer closed, and when the API last showed it is deciding
        self._closed_at: dict[str, float] = {}
        self._asked: dict[str, float] = {}
        self._wall = wall
        self._free = free_bytes or (lambda p: shutil.disk_usage(p).free)
        self._lock = threading.Lock()
        self._open: dict[str, CallCapture] = {}
        self._deleted: set[str] = set()
        #: captures a compose or post-call job is reading: a delete waits for the release
        self._readers: dict[str, int] = {}
        self._delete_on_release: set[str] = set()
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
        # C1: the old writer (a newer socket for the same booking supersedes it) is taken out under
        # the lock and closed AFTER the lock is released: its close needs the store lock too.
        with self._lock:
            self._deleted.discard(name)
            old = self._open.pop(name, None)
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
        with self._lock:
            stale = self._open.get(name)
            self._open[name] = cap
        if stale is not None:  # two opens raced: the later one wins, like the sockets
            stale.close()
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
                self._closed_at[name] = self._wall()

    def is_deleted(self, booking_id: str) -> bool:
        with self._lock:
            return folder_name(booking_id) in self._deleted

    def delete(self, booking_id: str) -> bool:
        """Delete one booking's capture (idempotent). True when something was there. While a job
        reads it, the files go at the job's release (the capture is already refused to new readers)."""
        name = folder_name(booking_id)
        with self._lock:
            cap = self._open.pop(name, None)
            self._deleted.add(name)
            busy = self._readers.get(name, 0) > 0
            if busy:
                self._delete_on_release.add(name)
        if cap is not None:
            cap.close()
        path = os.path.join(self.root, name)
        existed = os.path.isdir(path)
        if existed and not busy:
            shutil.rmtree(path, ignore_errors=True)
        with self._lock:
            self._used = self._measure()
        return existed

    # ── readers (compose and post-call jobs) ────────────────────────────

    def acquire(self, booking_id: str) -> CaptureReader | None:
        """A reader of a CLOSED capture (the call's socket is gone), or None. Release it after."""
        name = folder_name(booking_id)
        path = os.path.join(self.root, name)
        with self._lock:
            if name in self._open or name in self._deleted or not os.path.isdir(path):
                return None
            self._readers[name] = self._readers.get(name, 0) + 1
            self._asked[name] = self._wall()
        try:
            return CaptureReader(path)
        except OSError:
            self.release(booking_id)
            return None

    def release(self, booking_id: str) -> None:
        name = folder_name(booking_id)
        with self._lock:
            count = self._readers.get(name, 0) - 1
            if count > 0:
                self._readers[name] = count
                return
            self._readers.pop(name, None)
            purge = name in self._delete_on_release
            self._delete_on_release.discard(name)
        if purge:
            shutil.rmtree(os.path.join(self.root, name), ignore_errors=True)
            with self._lock:
                self._used = self._measure()

    def status(self, booking_id: str) -> dict[str, object]:
        """What this machine holds for a booking (the API routes compose to the holder)."""
        name = folder_name(booking_id)
        path = os.path.join(self.root, name)
        with self._lock:
            live = name in self._open
            gone = name in self._deleted
        if gone or not os.path.isdir(path):
            return dict(NOT_HELD)
        try:
            reader = CaptureReader(path)
        except OSError:
            return dict(NOT_HELD)
        with self._lock:
            self._asked[name] = self._wall()  # M9: the API is deciding about this capture
        cam = reader.span_ms("webcam")
        share = reader.span_ms("screenshare")
        return {
            "held": True,
            "live": live,
            "webcam_s": int(cam // 1000),
            "share_s": int(share // 1000),
            "complete": reader.complete(),
        }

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
                is_open = name in self._open or self._readers.get(name, 0) > 0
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
        """Captures that still hold the machine (M9; module docstring): being written, within the
        ask window after their call, or asked about by the API and younger than the hold time."""
        now = self._wall()
        count = 0
        try:
            entries = os.listdir(self.root)
        except OSError:
            return 0
        for name in entries:
            path = os.path.join(self.root, name)
            if not os.path.isdir(path):
                continue
            with self._lock:
                if name in self._deleted:
                    continue
                writing = name in self._open
                asked = name in self._asked
                closed_at = self._closed_at.get(name)
            if writing:
                count += 1
            elif asked:
                if now - self._created_s(path) < self.hold_s:
                    count += 1
            else:
                if closed_at is None:  # written before this process: its folder's last change
                    try:
                        closed_at = os.path.getmtime(path)
                    except OSError:
                        continue
                if now - closed_at < self.ask_window_s:
                    count += 1
        return count

    @property
    def used_bytes(self) -> int:
        return self._used


# ── reading a capture (compose, post-call) ──────────────────────────────────────

#: A webcam stream with no access unit for this long is "camera off" (or not captured).
STREAM_GAP_MS = 2_000
#: A socket gap this long means the capture missed part of the call (machine switch, lost socket).
SESSION_GAP_MS = 10_000


@dataclass(frozen=True)
class StreamIndex:
    pid: int
    kind: str
    path: str
    #: (abs_ms, offset, size) rows sorted by time
    rows: list[tuple[int, int, int]]


def merge_intervals(items: list[tuple[int, int]]) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    for a, b in sorted((a, b) for a, b in items if b > a):
        if out and a <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], b))
        else:
            out.append((a, b))
    return out


def interval_total(items: list[tuple[int, int]]) -> int:
    return sum(b - a for a, b in merge_intervals(items))


def interval_overlap(a: list[tuple[int, int]], b: list[tuple[int, int]]) -> int:
    a, b = merge_intervals(a), merge_intervals(b)
    i = j = 0
    total = 0
    while i < len(a) and j < len(b):
        lo, hi = max(a[i][0], b[j][0]), min(a[i][1], b[j][1])
        if hi > lo:
            total += hi - lo
        if a[i][1] < b[j][1]:
            i += 1
        else:
            j += 1
    return total


class CaptureReader:
    """Read-only view of one capture folder: streams, roles, socket sessions, energy envelopes."""

    def __init__(self, path: str) -> None:
        self.path = path
        self.streams: dict[tuple[int, str], StreamIndex] = {}
        for name in os.listdir(path):
            if not name.endswith(".idx") or not name.startswith("p"):
                continue
            stem = name[:-4]
            pid_txt, _, kind = stem[1:].partition("-")
            if not pid_txt.isdigit() or kind not in KINDS:
                continue
            with open(os.path.join(path, name), "rb") as fh:
                raw = fh.read()
            rows = [RECORD.unpack_from(raw, i) for i in range(0, len(raw) - RECORD.size + 1, RECORD.size)]
            rows.sort(key=lambda r: r[0])
            self.streams[(int(pid_txt), kind)] = StreamIndex(int(pid_txt), kind, os.path.join(path, stem + ".h264"), rows)
        self.roles: dict[int, str] = {}
        for row in self._jsonl("roles.jsonl"):
            if isinstance(row.get("p"), int) and isinstance(row.get("role"), str):
                self.roles[row["p"]] = row["role"]  # latest row per participant wins
        self.sessions = [
            (int(r["from"]), int(r["to"]))
            for r in self._jsonl("sessions.jsonl")
            if isinstance(r.get("from"), int) and isinstance(r.get("to"), int)
        ]

    def _jsonl(self, name: str) -> list[dict]:
        out: list[dict] = []
        try:
            with open(os.path.join(self.path, name), encoding="utf-8") as fh:
                for line in fh:
                    try:
                        row = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(row, dict):
                        out.append(row)
        except OSError:
            pass
        return out

    def candidate_pids(self) -> set[int]:
        """Ids whose latest map row is ``candidate`` (the live sticky rule's decision)."""
        return {pid for pid, role in self.roles.items() if role == "candidate"}

    def intervals(self, kind: str, pids: set[int] | None = None, gap_ms: int = STREAM_GAP_MS) -> list[tuple[int, int]]:
        """Times the stream of ``kind`` was being captured (rows closer than ``gap_ms`` join)."""
        spans: list[tuple[int, int]] = []
        for (pid, k), idx in self.streams.items():
            if k != kind or (pids is not None and pid not in pids) or not idx.rows:
                continue
            start = prev = idx.rows[0][0]
            for t, _off, _size in idx.rows[1:]:
                if t - prev > gap_ms:
                    spans.append((start, prev + 100))
                    start = t
                prev = t
            spans.append((start, prev + 100))
        return merge_intervals(spans)

    def span_ms(self, kind: str) -> int:
        return interval_total(self.intervals(kind))

    def complete(self) -> bool:
        """True when the socket sessions that wrote here leave no gap of 10 s or more."""
        spans = merge_intervals([(a, b + SESSION_GAP_MS) for a, b in self.sessions])
        return len(spans) == 1

    def access_units(self, pid: int, kind: str) -> Iterator[tuple[int, bytes]]:
        idx = self.streams.get((pid, kind))
        if idx is None:
            return
        with open(idx.path, "rb") as fh:
            for t, off, size in idx.rows:
                fh.seek(off)
                data = fh.read(size)
                if len(data) == size:
                    yield t, data

    def energy(self, track: str) -> list[tuple[int, int, float]]:
        """(abs_ms, samples, mean square) rows of one energy track, sorted by time."""
        try:
            with open(os.path.join(self.path, track + ".nrg"), "rb") as fh:
                raw = fh.read()
        except OSError:
            return []
        rows = [ENERGY.unpack_from(raw, i) for i in range(0, len(raw) - ENERGY.size + 1, ENERGY.size)]
        rows.sort(key=lambda r: r[0])
        return rows

    def energy_tracks(self) -> list[str]:
        return sorted(name[:-4] for name in os.listdir(self.path) if name.endswith(".nrg"))
