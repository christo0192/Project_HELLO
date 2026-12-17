"""Lexy's face episodes: when to speak about a face that left the camera (R1 Google Meet rounds).

Owner 2026-12-17: every time the candidate's face is not visible, Lexy intervenes, about 2 s after
it goes and roughly every 10 s while it stays gone, the mock call included, in her own words; she
asks and never accuses, and nothing here may block or change a verdict.

This module is PURE (no SDK, no session, an injected clock): ``FaceEpisodes`` turns the presence
states step 1's receiver accepts (``r1_lexy_sight``: present, absent, stalled, unknown, by this
worker's own receive time) into "the line of kind K is due now".  Two drivers use it:

* ``log`` (``FaceLogDriver``): a 0.25 s tick logs ``r1_face_would_speak`` when she WOULD speak
  and the gate measurements (packet loss, receive gaps, delays).  It never speaks.
* ``say`` (``r1_face_episode.FaceEpisodeMixin``): the session holds the interview and speaks.

THE RULES (design v3 B, the PR 5 brief, the lab review's lessons in ``briefs/pr7-notes.md``):

* An ``absent`` packet opens an episode at once (the watcher already waited 1.4 s).  The first line
  is due at once; while she or the candidate is speaking it waits for a pause, at most
  ``FIRST_WAIT_S`` (1.0 s), then cuts in anyway.  If the face is back (``present``) before she could
  speak, the line is the past-tense one and the episode ends after it.
* Repeats every ``REPEAT_S`` (10 s, plus or minus ``REPEAT_JITTER_S``) from the end of her last face
  line while the face stays absent (no limit, no cooldown: owner).  ``stalled`` and ``unknown`` pause
  repeats; ``stalled`` for ``STALLED_LINE_S`` gives one "your video has stopped" line; ``unknown`` for
  ``UNKNOWN_SETTLE_S`` ends the episode ("settle"); so does a stall that goes on
  ``UNKNOWN_SETTLE_S`` after the stalled line (B2: nothing holds an interview for ever).
* Back: only after ``present`` has held ``BACK_HOLD_S`` (1.0 s) by receive times: the acknowledgement,
  and the episode ends.
* An ``absent`` within ``CONTINUE_S`` (3 s) of an episode's end continues the SAME episode: no new
  first line, and a repeat is due AT ONCE (lesson 4: the 10 s clock does not apply to a re-entry
  after an acknowledgement or a past-tense line).
"""
from __future__ import annotations

import random
from collections import Counter
from dataclasses import dataclass, field
from typing import Any, Callable

# ---- timings (seconds, the session's clock) ------------------------------------------------------
FIRST_WAIT_S = 1.0
REPEAT_S = 10.0
REPEAT_JITTER_S = 1.0
BACK_HOLD_S = 1.0
CONTINUE_S = 3.0
STALLED_LINE_S = 10.0
UNKNOWN_SETTLE_S = 20.0
#: the log driver's estimate of how long a line plays (``say`` uses the real end)
FACE_LINE_EST_S = 3.0
LOG_TICK_S = 0.25

KIND_FIRST = "first"
KIND_REPEAT = "repeat"
KIND_PAST = "past"
KIND_ACK = "ack"
KIND_STALLED = "stalled"
KIND_SETTLE = "settle"
LINE_KINDS = (KIND_FIRST, KIND_REPEAT, KIND_PAST, KIND_ACK, KIND_STALLED, KIND_SETTLE)
#: the kinds after which the episode is over
ENDING_KINDS = frozenset({KIND_PAST, KIND_ACK, KIND_SETTLE})

KEYS = ("present", "absent", "stalled", "unknown")

# ---- the packet fields PR 3 adds (closed words; validated by r1_lexy_sight) ----------------------
FACE_MODES = ("log", "say")

# An episode ended by one of these is closed for good: an absence right after it is a new episode.
# ``stalled``: settled after a stall (B2), never continued either.
NO_CONTINUE = frozenset({"camera", "departed", "error", "stalled"})


@dataclass
class Episode:
    """One absence as Lexy treats it (a continuation within 3 s is the same episode)."""

    number: int
    opened_at: float
    wire: str | None = None
    absent_ms_at_receipt: int | None = None
    due_at: float = 0.0
    first_said: bool = False
    speaking: bool = False
    last_end: float | None = None
    repeat_gap: float = REPEAT_S
    stalled_said: bool = False
    reentry: bool = False
    continued: int = 0
    ended_at: float | None = None
    ended_by: str | None = None
    lines: Counter = field(default_factory=Counter)
    first_delay: float | None = None

    @property
    def open(self) -> bool:
        return self.ended_at is None

    @property
    def episode_id(self) -> str:
        """The id utterance rows carry: the watcher's ``<epoch>-<n>`` when it sent one, else ours."""
        return self.wire or f"v-{self.number}"


class FaceEpisodes:
    """The decision engine (pure; injected clock values; ``rng`` for the repeat jitter)."""

    def __init__(self, *, rng: random.Random | None = None) -> None:
        self._rng = rng or random.Random()
        self.key: str | None = None
        self.since: float = 0.0
        self.episode: Episode | None = None
        self.episodes = 0
        self.continued = 0
        # After ``end(..., quiet=True)`` (a failure): no new episode until the state changes.
        self.quiet = False

    # -------------------------------------------------------------------------------- input

    def observe(
        self, key: str, now: float, *, wire: str | None = None, absent_ms: int | None = None,
        may_open: bool = True,
    ) -> str | None:
        """A presence state (packet or tick).  Returns ``opened`` or ``continued`` when an
        absence starts an episode, else None.  ``may_open`` False (the camera pause holds the
        interview): the state is noted, no episode starts."""
        if key not in KEYS:
            key = "unknown"
        if key != self.key:
            self.key = key
            self.since = now
            self.quiet = False
        ep = self.episode
        if ep is not None and ep.open and wire and ep.wire is None:
            ep.wire = wire
        if key != "absent":
            return None
        if ep is not None and ep.open:
            return None
        if self.quiet or not may_open:
            return None
        if (
            ep is not None
            and ep.ended_at is not None
            and ep.first_said
            and ep.ended_by not in NO_CONTINUE
            and now - ep.ended_at <= CONTINUE_S + 1e-9
        ):
            ep.ended_at = None
            ep.ended_by = None
            ep.reentry = True
            ep.due_at = now
            ep.continued += 1
            self.continued += 1
            if wire and ep.wire is None:
                ep.wire = wire
            return "continued"
        self.episodes += 1
        self.episode = Episode(
            number=self.episodes, opened_at=now, wire=wire or None, absent_ms_at_receipt=absent_ms,
            due_at=now, repeat_gap=self._gap(),
        )
        return "opened"

    # ------------------------------------------------------------------------------- decisions

    def open_episode(self) -> Episode | None:
        ep = self.episode
        return ep if ep is not None and ep.open else None

    def step(self, now: float, *, busy: bool = False) -> str | None:
        """The line kind due NOW, or None.  ``busy``: she or the candidate is speaking (the first
        line and a repeat wait for a pause, at most ``FIRST_WAIT_S`` past their due time)."""
        ep = self.open_episode()
        if ep is None or ep.speaking:
            return None
        key = self.key or "unknown"
        if not ep.first_said:
            if busy and now < ep.due_at + FIRST_WAIT_S - 1e-9:
                return None
            return KIND_PAST if key == "present" else KIND_FIRST
        if key == "present":
            return KIND_ACK if now - self.since >= BACK_HOLD_S - 1e-9 else None
        if key == "absent":
            due = ep.due_at if ep.reentry else self._repeat_due(ep)
            if due is None or now < due - 1e-9:
                return None
            if busy and now < due + FIRST_WAIT_S - 1e-9:
                return None
            return KIND_REPEAT
        if key == "stalled":
            if not ep.stalled_said:
                return KIND_STALLED if now - self.since >= STALLED_LINE_S - 1e-9 else None
            # B2 (review of #649): after the one stalled line she settles as for unknown, so a
            # stall that goes on never holds the interview for ever.
            return KIND_SETTLE if now >= self._stalled_settle_at(ep) - 1e-9 else None
        if now - self.since >= UNKNOWN_SETTLE_S - 1e-9:
            return KIND_SETTLE
        return None

    def wake_in(self, now: float, *, busy: bool = False) -> float | None:
        """Seconds until ``step`` may return a line by time alone (None: nothing scheduled)."""
        ep = self.open_episode()
        if ep is None or ep.speaking:
            return None
        key = self.key or "unknown"
        moments: list[float] = []
        if not ep.first_said:
            moments.append(ep.due_at + (FIRST_WAIT_S if busy else 0.0))
        elif key == "present":
            moments.append(self.since + BACK_HOLD_S)
        elif key == "absent":
            due = ep.due_at if ep.reentry else self._repeat_due(ep)
            if due is not None:
                moments.append(due + (FIRST_WAIT_S if busy and now >= due else 0.0))
        elif key == "stalled":
            if not ep.stalled_said:
                moments.append(self.since + STALLED_LINE_S)
            else:
                moments.append(self._stalled_settle_at(ep))
        else:
            moments.append(self.since + UNKNOWN_SETTLE_S)
        if not moments:
            return None
        return max(0.0, min(moments) - now)

    def _stalled_settle_at(self, ep: Episode) -> float:
        """``UNKNOWN_SETTLE_S`` after her last line, from no earlier than the stall's start."""
        last = ep.last_end if ep.last_end is not None else self.since
        return max(last, self.since) + UNKNOWN_SETTLE_S

    def hold_due(self) -> bool:
        """An episode is open and its first line not said yet (or it was re-entered within 3 s of
        its end): the interview must be held."""
        ep = self.open_episode()
        return ep is not None and (not ep.first_said or ep.reentry)

    # ------------------------------------------------------------------------- her lines

    def line_started(self, kind: str, now: float) -> None:
        ep = self.open_episode()
        if ep is None:
            return
        ep.speaking = True
        ep.lines[kind] += 1
        if kind in (KIND_FIRST, KIND_PAST) and not ep.first_said:
            ep.first_said = True
            ep.first_delay = max(0.0, now - ep.opened_at)
        if kind == KIND_STALLED:
            ep.stalled_said = True
        if kind == KIND_REPEAT:
            ep.reentry = False

    def line_ended(self, kind: str, now: float) -> None:
        ep = self.open_episode()
        if ep is None:
            return
        ep.speaking = False
        ep.last_end = now
        ep.repeat_gap = self._gap()
        if kind in ENDING_KINDS:
            ep.ended_at = now
            ep.ended_by = kind
            if kind == KIND_SETTLE:
                ep.ended_by = "stalled" if self.key == "stalled" else "unknown"
                if self.key == "stalled":
                    self.quiet = True  # closed until the face state really changes

    def end(self, now: float, ended_by: str, *, quiet: bool = False) -> None:
        """The episode ends without her line (the camera took over, a departure, a failure).
        It is never continued; ``quiet``: no new episode either until the state changes."""
        ep = self.open_episode()
        if ep is not None:
            ep.speaking = False
            ep.ended_at = now
            ep.ended_by = ended_by
        if quiet:
            self.quiet = True

    # ------------------------------------------------------------------------------ helpers

    @staticmethod
    def _repeat_due(ep: Episode) -> float | None:
        return None if ep.last_end is None else ep.last_end + ep.repeat_gap

    def _gap(self) -> float:
        return REPEAT_S + self._rng.uniform(-REPEAT_JITTER_S, REPEAT_JITTER_S)


# ============================================================================ measurement (log)


def _percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    rank = max(1, -(-len(ordered) * pct // 100))  # nearest rank
    return ordered[int(min(len(ordered), rank)) - 1]


class PacketStats:
    """The gate's packet measurements: loss by ``seq`` gaps within an epoch, receive intervals."""

    def __init__(self) -> None:
        self.packets = 0
        self.gaps = 0
        self.missing = 0
        self.epochs = 0
        self._last: tuple[int, int] | None = None
        self._last_at: float | None = None
        self.intervals: list[float] = []
        self.machine_known = False

    def note(self, epoch: int, seq: int, received_at: float, machine: str | None) -> int:
        """Count one accepted packet; returns how many packets the gap before it lost (0: none)."""
        self.packets += 1
        if machine:
            self.machine_known = True
        lost = 0
        if self._last is None or epoch != self._last[0]:
            self.epochs += 1  # a new epoch is not a gap
        elif seq > self._last[1] + 1:
            lost = seq - self._last[1] - 1
            self.gaps += 1
            self.missing += lost
        if self._last_at is not None:
            self.intervals.append(max(0.0, received_at - self._last_at))
            del self.intervals[:-2000]
        self._last = (epoch, seq)
        self._last_at = received_at
        return lost

    @property
    def loss_pct(self) -> float:
        total = self.packets + self.missing
        return 0.0 if total == 0 else 100.0 * self.missing / total


class FaceLogDriver:
    """``log`` mode: follows the episodes and logs when Lexy WOULD speak (never speaks).

    ``state()`` is the receiver's state key now (``unknown`` once packets stop for 12 s);
    ``agent_speaking()`` / ``user_speaking()`` read the session; ``log(error_type, **meta)``.
    """

    def __init__(
        self,
        *,
        clock: Callable[[], float],
        state: Callable[[], str | None],
        agent_speaking: Callable[[], bool],
        user_speaking: Callable[[], bool],
        log: Callable[..., None],
        rng: random.Random | None = None,
    ) -> None:
        self._clock = clock
        self._state = state
        self._agent = agent_speaking
        self._user = user_speaking
        self._log = log
        self.engine = FaceEpisodes(rng=rng)
        self.would: Counter = Counter()
        self.first_delays: list[float] = []
        self.absent_receipts: list[int] = []
        self._said_as_log = False

    def note_say_as_log(self) -> None:
        if not self._said_as_log:
            self._said_as_log = True
            self._emit("r1_face_mode", error_category="say_as_log")

    def on_packet(self, key: str, received_at: float, wire: str | None, absent_ms: int | None) -> None:
        opened = self.engine.observe(key, received_at, wire=wire, absent_ms=absent_ms)
        if opened == "opened" and absent_ms is not None:
            self.absent_receipts.append(absent_ms)
        if opened == "continued":
            self._emit("r1_face_episode", error_category="continued",
                       schema=self.engine.episode.episode_id if self.engine.episode else None)
        self.tick(received_at)

    def tick(self, now: float | None = None) -> str | None:
        now = self._clock() if now is None else now
        key = self._state()
        if key is not None:
            self.engine.observe(key, now)
        agent, user = self._safe(self._agent), self._safe(self._user)
        kind = self.engine.step(now, busy=agent or user)
        if kind is None:
            return None
        ep = self.engine.open_episode()
        assert ep is not None
        delay = max(0.0, now - ep.opened_at)
        if kind in (KIND_FIRST, KIND_PAST) and not ep.first_said:
            self.first_delays.append(delay)
        waited = "agent" if agent else "user" if user else "none"
        self.would[kind] += 1
        self._emit(
            "r1_face_would_speak", error_category=kind, schema=ep.episode_id,
            duration_sec=round(delay, 3), option_count=ep.absent_ms_at_receipt,
            rejection_reason=waited,
        )
        self.engine.line_started(kind, now)
        self.engine.line_ended(kind, now + FACE_LINE_EST_S)
        return kind

    def summary(self, stats: PacketStats) -> None:
        """``r1_face_summary``: one closed line per number (the gate reads these)."""
        absent = [float(v) for v in self.absent_receipts]
        # Counts (``option_count``): loss in basis points, absent_ms in milliseconds.
        counts: list[tuple[str, float | None]] = [
            ("packets", stats.packets), ("gaps", stats.gaps), ("missing", stats.missing),
            ("loss_bp", round(stats.loss_pct * 100)), ("episodes", self.engine.episodes),
            ("continued", self.engine.continued),
            ("absent_ms_p50", _percentile(absent, 50)), ("absent_ms_p95", _percentile(absent, 95)),
            ("machine_known", 1 if stats.machine_known else 0),
        ]
        counts += [(f"would_{kind}", self.would.get(kind, 0)) for kind in LINE_KINDS]
        # Seconds (``duration_sec``).
        seconds: list[tuple[str, float | None]] = [
            ("first_delay_p50", _percentile(self.first_delays, 50)),
            ("first_delay_p95", _percentile(self.first_delays, 95)),
            ("receive_interval_p95", _percentile(stats.intervals, 95)),
        ]
        for name, value in counts:
            if value is not None:
                self._emit("r1_face_summary", schema=name, option_count=int(round(value)))
        for name, value in seconds:
            if value is not None:
                self._emit("r1_face_summary", schema=name, duration_sec=round(float(value), 3))

    def _emit(self, error_type: str, **meta: Any) -> None:
        try:
            self._log(error_type, **{key: value for key, value in meta.items() if value is not None})
        except Exception:  # noqa: BLE001 - measurement never disturbs the call
            pass

    @staticmethod
    def _safe(probe: Callable[[], bool]) -> bool:
        try:
            return bool(probe())
        except Exception:  # noqa: BLE001
            return False
