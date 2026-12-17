"""Slice 1 (Lexy camera truth): the candidate's camera state, made from the samples the watcher
already takes.

Nothing here adds a sample, a rule or a threshold. The pipeline feeds it:

- ``frame_arrived`` for every decoded webcam frame of the established candidate (wall clock),
- ``sample`` for every FULL-frame face sample of the candidate (the existing 2-a-second samples),
- ``stale`` for every candidate frame the 10 s rule dropped (``STALE_MS`` in ``media``),
- ``tick`` on the existing 200 ms wall tick.

A change is published only once two observations in a row agree. Times here are this machine's
wall clock and only ever turn into DURATIONS (``absent_ms``): nothing is compared across machines.
"""

from __future__ import annotations

from dataclasses import dataclass

#: frames missing this long while the socket lives = the video stalled (same gap as CAMERA_GAP_MS)
PRESENCE_STALL_MS = 2_000
#: observations in a row that must agree before a change is published
PRESENCE_AGREE = 2
#: the publisher re-sends the latest state this often when nothing changes
PRESENCE_HEARTBEAT_S = 5.0
#: one presence post may take this long; a slower one is dropped (never retried)
PRESENCE_POST_TIMEOUT_S = 3.0
#: faces counted are bounded like the API schema
PRESENCE_MAX_FACES = 32
#: absent_ms is bounded like the API schema (one day)
PRESENCE_MAX_ABSENT_MS = 86_400_000

FACE_WORDS = ("present", "absent", "unknown")
VIDEO_WORDS = ("on", "stalled", "unknown")
WHY_WORDS = ("ok", "speaker_view", "lag", "stalled")


@dataclass(frozen=True)
class PresenceState:
    face: str
    faces: int
    video: str
    why: str


#: no candidate established yet: nothing can be said about the camera
NO_CANDIDATE = PresenceState("unknown", 0, "unknown", "ok")
#: the bind's video source is the speaker view: the tile shows whoever speaks
SPEAKER_VIEW = PresenceState("unknown", 0, "unknown", "speaker_view")
#: the candidate's frames stopped while the socket lives
STALLED = PresenceState("unknown", 0, "stalled", "stalled")
#: the candidate's frames arrive too late to say anything (the 10 s rule)
LAGGING = PresenceState("unknown", 0, "on", "lag")


@dataclass(frozen=True)
class PresenceOut:
    """A published change. ``absent_since_ms`` is the wall time the absence began (else None)."""

    state: PresenceState
    absent_since_ms: int | None


def absent_ms(out: PresenceOut, now_ms: int) -> int:
    """How long the published absence has lasted, as a bounded duration (0 unless absent)."""
    if out.state.face != "absent" or out.absent_since_ms is None:
        return 0
    return max(0, min(PRESENCE_MAX_ABSENT_MS, now_ms - out.absent_since_ms))


class PresenceTracker:
    def __init__(self) -> None:
        self.published: PresenceState | None = None
        self._candidate: PresenceState | None = None
        self._candidate_since = 0
        self._streak = 0
        self._absent_since: int | None = None
        self._frame_pid: int | None = None
        self._frame_wall: int | None = None
        self.changes = 0

    def _observe(self, state: PresenceState, wall_ms: int) -> PresenceOut | None:
        if state == self._candidate:
            self._streak += 1
        else:
            self._candidate = state
            self._candidate_since = wall_ms
            self._streak = 1
        if self._streak < PRESENCE_AGREE or state == self.published:
            return None
        if state.face == "absent":
            if self.published is None or self.published.face != "absent":
                self._absent_since = self._candidate_since
        else:
            self._absent_since = None
        self.published = state
        self.changes += 1
        return PresenceOut(state, self._absent_since)

    def frame_arrived(self, pid: int, wall_ms: int) -> None:
        self._frame_pid = pid
        self._frame_wall = wall_ms

    def sample(self, faces: int, wall_ms: int) -> PresenceOut | None:
        n = max(0, min(PRESENCE_MAX_FACES, int(faces)))
        return self._observe(PresenceState("present" if n > 0 else "absent", n, "on", "ok"), wall_ms)

    def stale(self, wall_ms: int) -> PresenceOut | None:
        return self._observe(LAGGING, wall_ms)

    def tick(self, wall_ms: int, *, video_bound: bool, candidate_id: int | None) -> PresenceOut | None:
        """Observe what samples cannot: speaker view, no candidate, or frames that stopped."""
        if not video_bound:
            return self._observe(SPEAKER_VIEW, wall_ms)
        if candidate_id is None:
            return self._observe(NO_CANDIDATE, wall_ms)
        if self._frame_pid != candidate_id or self._frame_wall is None or wall_ms - self._frame_wall > PRESENCE_STALL_MS:
            return self._observe(STALLED, wall_ms)
        return None
