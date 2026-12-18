"""Slice 1 (Lexy camera truth): the candidate's camera state, made from the samples the watcher
already takes.

Nothing here adds a sample, a rule or a threshold. The pipeline feeds it:

- ``frame_arrived`` for every decoded webcam frame of the established candidate (wall clock),
- ``sample`` for every FULL-frame face sample of the candidate (the existing 2-a-second samples),
- ``stale`` for every candidate frame the 10 s rule dropped (``STALE_MS`` in ``media``),
- ``tick`` on the existing 200 ms wall tick.

A change of ``face``/``video``/``why`` is published only once two observations in a row agree on
them; the face COUNT is not part of that agreement: the latest count is published as it comes,
quietly (the publisher's next beat carries it), so a count that flickers between 1 and 2 can never
leave a stale count published. Times here are this machine's
wall clock and only ever turn into DURATIONS (``absent_ms``): nothing is compared across machines.

PR 4 (Lexy face every time) adds a second, rule-driven way to say present/absent, used only when
the bind carries ``face_every_time`` and the watcher's ``R1_WATCH_PRESENCE_SAMPLES`` is on. The
pipeline then runs a presence-only ``FaceAbsentRule`` over 5-a-second detector samples and calls:

- ``rule_start`` when that rule opens an episode: ``absent`` is published AT ONCE (no agreement);
- ``rule_end`` when it closes one on ``face_back``: ``present`` is published AT ONCE; any other end
  (camera off, socket close) publishes nothing, and the wall tick says ``stalled`` as before;
- ``fast_sample`` for every presence-rule sample in between: ``absent`` while the rule is open,
  ``present`` with the face count when a face is seen and the rule is closed (count changes still
  need two agreeing samples), and NOTHING for a face-less sample while the rule is closed (the
  rule, not one sample, decides absence).

Outs made this way carry ``fast=True``, the episode id while it is open (and on the ``present``
that ends it), and the episode's start on Recall's clock with a ``PresenceClock`` so the session
can compute ``absent_ms`` from the watcher's own clocks (``fast_absent_ms``).
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace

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
#: PR 4: the presence rule's absence (a face count is never claimed while it is open)
ABSENT = PresenceState("absent", 0, "on", "ok")


#: Lexy identity speaks (SECTION 0.1): the identity object's closed words and integer bounds
IDENTITY_FACE_WORDS = ("ok", "mismatch", "unknown")
IDENTITY_VOICE_WORDS = ("ok", "mismatch", "unknown", "enrolling")
IDENTITY_LIPS_WORDS = ("ok", "still", "unknown")
IDENTITY_TMPL_WORDS = ("off", "collecting", "locked", "late")
IDENTITY_MAX_EPISODE = 999_999
IDENTITY_MAX_EVIDENCE = 65_535
IDENTITY_MAX_BYTES = 160


@dataclass(frozen=True)
class IdentityState:
    """SECTION 0.1: what the live identity hub says about the candidate. Closed words and bounded
    integers only (no similarity, embedding, time or text). ``fe``/``ve``/``le`` = the number of the
    latest episode of each kind on this socket; ``vn``/``ln`` = the open voice/lips episode's evidence."""

    face: str = "unknown"
    voice: str = "enrolling"
    lips: str = "unknown"
    tmpl: str = "off"
    fe: int = 0
    ve: int = 0
    le: int = 0
    vn: int = 0
    ln: int = 0
    #: review R3: the one object sent after a rollback (never part of the body or of equality)
    final: bool = field(default=False, compare=False)

    def body(self) -> dict[str, object]:
        """The wire object, every word checked against its closed list and every integer clamped."""

        def word(value: str, words: tuple[str, ...]) -> str:
            return value if value in words else "unknown" if "unknown" in words else words[0]

        def clamp(value: int, top: int) -> int:
            return max(0, min(top, int(value)))

        return {
            "v": 1,
            "face": word(self.face, IDENTITY_FACE_WORDS),
            "voice": word(self.voice, IDENTITY_VOICE_WORDS),
            "lips": word(self.lips, IDENTITY_LIPS_WORDS),
            "tmpl": word(self.tmpl, IDENTITY_TMPL_WORDS),
            "fe": clamp(self.fe, IDENTITY_MAX_EPISODE),
            "ve": clamp(self.ve, IDENTITY_MAX_EPISODE),
            "le": clamp(self.le, IDENTITY_MAX_EPISODE),
            "vn": clamp(self.vn, IDENTITY_MAX_EVIDENCE),
            "ln": clamp(self.ln, IDENTITY_MAX_EVIDENCE),
        }

    def urgent_against(self, before: IdentityState | None) -> bool:
        """An episode opened or closed (published at once); anything else waits for the beat."""
        if before is None:
            return False
        return (
            (self.fe, self.ve, self.le) != (before.fe, before.ve, before.le)
            or (self.face == "mismatch") != (before.face == "mismatch")
            or (self.voice == "mismatch") != (before.voice == "mismatch")
            or (self.lips == "still") != (before.lips == "still")
        )


class PresenceClock:
    """PR 4: the last frame the presence rule saw, as (Recall ``t_ms``, this machine's monotonic
    seconds at decode). Written by the call's worker thread as one tuple, read by the publisher."""

    def __init__(self) -> None:
        self.anchor: tuple[int, float] | None = None


@dataclass(frozen=True)
class PresenceOut:
    """A published change. ``absent_since_ms`` is the wall time the absence began (else None).

    PR 4 fields (defaults = step 1's out exactly): ``fast`` = made by the presence rule's path;
    ``episode`` = the open episode's id (or, with ``episode_ended``, the one this ``present`` ended);
    ``started_media_ms`` = the episode's first face-less sample on Recall's clock; ``clock`` = the
    pipeline's ``PresenceClock``."""

    state: PresenceState
    absent_since_ms: int | None
    episode: str | None = None
    episode_ended: bool = False
    started_media_ms: int | None = None
    clock: PresenceClock | None = field(default=None, compare=False)
    fast: bool = False
    #: only the face count changed: the publisher keeps it as the latest state and sends it at its
    #: next beat (no immediate post)
    quiet: bool = field(default=False, compare=False)
    #: Lexy identity speaks (A1, W-I1): the live identity state carried with this out (None = none;
    #: the session sends it only with the bind's identity block and ``R1_WATCH_IDENTITY_LIVE=on``)
    identity: IdentityState | None = field(default=None, compare=False)
    #: A1: only the identity changed. The publisher keeps the presence out it already holds (so a
    #: first-post field such as an ended episode is never lost) and takes the identity from this one
    identity_only: bool = field(default=False, compare=False)


def _agree_key(state: PresenceState) -> tuple[str, str, str]:
    """What two observations must agree on before a change is published (never the count)."""
    return (state.face, state.video, state.why)


def absent_ms(out: PresenceOut, now_ms: int) -> int:
    """How long the published absence has lasted, as a bounded duration (0 unless absent)."""
    if out.state.face != "absent" or out.absent_since_ms is None:
        return 0
    return max(0, min(PRESENCE_MAX_ABSENT_MS, now_ms - out.absent_since_ms))


def fast_absent_ms(out: PresenceOut, mono_now_s: float) -> int | None:
    """PR 4: how long the absence has lasted on the watcher's own clocks, or None when it cannot be
    said this way: (last presence frame's Recall time - episode start's Recall time) + (now - that
    frame's decode time on this machine's monotonic clock). Two same-clock differences, bounded."""
    if out.state.face != "absent" or out.started_media_ms is None or out.clock is None:
        return None
    anchor = out.clock.anchor
    if anchor is None:
        return None
    t_ms, mono_s = anchor
    value = (t_ms - out.started_media_ms) + (mono_now_s - mono_s) * 1000
    return int(max(0, min(PRESENCE_MAX_ABSENT_MS, value)))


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
        # PR 4: the presence rule's open episode (fast mode only)
        self._rule_open = False
        self._episode: str | None = None
        self._episode_started: int | None = None
        self._clock: PresenceClock | None = None
        #: PR 4: set by the pipeline while presence samples are on; every out is then ``fast``
        #: (so every post carries the machine id), with the episode fields only while one is open
        self.fast_clock: PresenceClock | None = None
        #: A1 (W-I1): the latest live identity state, carried on every out (None: no live hub)
        self.identity: IdentityState | None = None

    def _make(self, state: PresenceState) -> PresenceOut:
        if self._rule_open:
            out = PresenceOut(state, self._absent_since, self._episode, False, self._episode_started, self._clock, True)
        elif self.fast_clock is not None:
            out = PresenceOut(state, self._absent_since, None, False, None, self.fast_clock, True)
        else:
            out = PresenceOut(state, self._absent_since)
        return out if self.identity is None else replace(out, identity=self.identity)

    def identity_update(self, identity: IdentityState, urgent: bool = False) -> PresenceOut | None:
        """A1 (W-I1): the live identity state changed. Re-sends the published presence state with it:
        at once when an episode opened or closed, else quietly (the publisher's next beat). Nothing
        before a presence state was published (the first one then carries the identity)."""
        before, self.identity = self.identity, identity
        if self.published is None or identity == before:
            return None
        quiet = not (urgent or identity.urgent_against(before))
        return replace(self._make(self.published), identity_only=True, quiet=quiet)

    def _publish_now(self, state: PresenceState, wall_ms: int) -> None:
        self._candidate = state
        self._candidate_since = wall_ms
        self._streak = PRESENCE_AGREE
        self.published = state
        self.changes += 1

    def _key(self, state: PresenceState) -> object:
        """What two observations must agree on. With presence samples on (``fast_clock`` set) it is
        face, video and why, and the count follows the latest sample; with them off it is the whole
        state, count included, exactly as before PR 4 (one sample never publishes a new count)."""
        return state if self.fast_clock is None else _agree_key(state)

    def _observe(self, state: PresenceState, wall_ms: int) -> PresenceOut | None:
        key = self._key(state)
        if self._candidate is not None and key == self._key(self._candidate):
            self._streak += 1
        else:
            self._candidate_since = wall_ms
            self._streak = 1
        self._candidate = state
        if self.published is not None and key == self._key(self.published):
            if state.faces == self.published.faces:
                return None
            # the same face/video state with another count: the latest count, no agreement needed
            self.published = state
            self.changes += 1
            return replace(self._make(state), quiet=True)
        if self._streak < PRESENCE_AGREE:
            return None
        if self._rule_open:
            pass  # PR 4: the episode's own start stands (set by rule_start)
        elif state.face == "absent":
            if self.published is None or self.published.face != "absent":
                self._absent_since = self._candidate_since
        else:
            self._absent_since = None
        self.published = state
        self.changes += 1
        return self._make(state)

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

    # ── PR 4: the presence rule drives present/absent ─────────────────────

    def rule_start(
        self, wall_ms: int, episode: str | None, started_media_ms: int, absent_since_wall_ms: int, clock: PresenceClock
    ) -> PresenceOut:
        """The presence rule opened an episode: ``absent`` now, whatever was published."""
        self._rule_open = True
        self._episode = episode
        self._episode_started = started_media_ms
        self._clock = clock
        self._absent_since = absent_since_wall_ms
        self._publish_now(ABSENT, wall_ms)
        return self._make(ABSENT)

    def rule_end(self, faces: int, wall_ms: int, ended_by: object) -> PresenceOut | None:
        """The presence rule closed its episode. ``face_back``: ``present`` now, carrying the ended
        episode once. Anything else (camera off, close): nothing is claimed."""
        episode, started, clock = self._episode, self._episode_started, self._clock
        self.rule_release()
        if ended_by != "face_back":
            return None
        state = PresenceState("present", max(1, min(PRESENCE_MAX_FACES, int(faces))), "on", "ok")
        self._absent_since = None
        self._publish_now(state, wall_ms)
        return PresenceOut(state, None, episode, True, started, clock, True, identity=self.identity)

    def rule_close(self, wall_ms: int) -> PresenceOut | None:
        """The presence block went away or changed (a re-bind): the open episode closes with one
        final post of the state as published, carrying its id once (``episode_ended``). The state
        itself stays, so step 1 (or the new rule) carries on from it."""
        if not self._rule_open:
            return None
        episode, started, clock = self._episode, self._episode_started, self._clock
        self.rule_release()
        state = self.published if self.published is not None else ABSENT
        self.changes += 1
        return PresenceOut(state, self._absent_since, episode, True, started, clock, True, identity=self.identity)

    def rule_release(self) -> None:
        """Forget the open episode without publishing (its rule went away)."""
        self._rule_open = False
        self._episode = None
        self._episode_started = None

    def fast_sample(self, faces: int, rule_open: bool, wall_ms: int) -> PresenceOut | None:
        """One presence-rule sample between rule edges (see the module docstring)."""
        if rule_open:
            return self._observe(ABSENT, wall_ms)
        n = max(0, min(PRESENCE_MAX_FACES, int(faces)))
        if n == 0:
            return None
        return self._observe(PresenceState("present", n, "on", "ok"), wall_ms)
