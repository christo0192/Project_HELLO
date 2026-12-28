"""Lexy's identity episodes: when to speak about a different face, a different voice, or speech
while the candidate's lips are still (R1 Google Meet rounds).

Owner 2026-12-18 (design v2, packet A2, rules V2-V6): she asks and never accuses; she says nothing
while a state is ``unknown``; nothing here may block or change a verdict or end the interview.

This module is PURE (no SDK, no session, an injected clock), as ``r1_face_presence`` is:
``IdentityEpisodes`` turns the relayed ``identity`` object (``r1_lexy_sight.IdentityPacket``, the
contract in design v2 section 0.1 plus the API's ``modes``) into "the line L about kinds K is due
now".  The session side is ``r1_identity_episode.IdentityEpisodeMixin``.

THE RULES:

* A kind opens an episode when its state becomes ``mismatch`` (face, voice) or ``still`` (lips)
  under a watcher episode number (``fe``, ``ve``, ``le``) not seen closed before.  Its first line is
  due ``FIRST_DELAY_S`` later; while she or the candidate is speaking it waits for a pause, at most
  ``FIRST_WAIT_S`` past due.  It closes without a word when the state is ``ok`` before her first line
  (``fixed_before_line``).
* Repeats: face every ``REPEAT_S`` (plus or minus ``REPEAT_JITTER_S``) after her last line ended,
  while ``mismatch``; voice and lips at the same pace and ONLY when the evidence counter (``vn``,
  ``ln``) grew since her previous line.  No cap on the number of repeats.
* Thanks (``ack``): face after ``ok`` held ``BACK_HOLD_S``; voice and lips at once.  The episode ends.
* ``unknown`` (any word but the bad one and ``ok``, no ``identity`` in the packet, or no packet for
  ``PACKET_SILENCE_S``): no line, no repeat, no thanks, no hold.  The episode's timers are suspended
  (shifted by the unknown span when the state comes back).  Unknown for ``PACKET_SILENCE_S`` ends
  the episode without a word (``unknown``).  The same watcher episode (kind, epoch, number)
  reporting bad again continues it: the first line is never said twice, the repeats keep their
  schedule (the unknown time paused it) and the 60 s hold budget is the watcher episode's, spent
  once.  A face episode that was over for a repeat gap or longer is told again ``FIRST_DELAY_S`` after it
  is bad again, and held from that line.  A new number or a new epoch is a fresh episode.
* The watcher stops asserting (all three ``unknown`` with ``tmpl`` ``off``: its rollback object)
  or a new watcher epoch: every open episode ends at once, without a word (``rollback``, ``epoch``).
* The wrong-face hold lasts at most ``FACE_HOLD_CAP_S`` of hold time after her first line: the
  unknown, media and face-missing time AFTER that line is not charged; time before it never
  extends the cap.
* Priority face > lips > voice; at most one line at a time.  Two first lines due within
  ``COMBINE_S`` of each other are one combined first line.
"""
from __future__ import annotations

import random
from collections import Counter
from dataclasses import dataclass, field
from typing import Any

# ---- timings (seconds, the session's clock) ------------------------------------------------------
FIRST_DELAY_S = 1.0
FIRST_WAIT_S = 1.0
REPEAT_S = 15.0
REPEAT_JITTER_S = 1.0
BACK_HOLD_S = 1.0
#: no identity line within this long after any other integrity, face or scene line ended
OTHER_LINE_GAP_S = 3.0
COMBINE_S = 2.0
#: the watcher episodes ended by ``unknown`` that may continue (the most recent ones only)
UNSETTLED_KEEP = 16
PACKET_SILENCE_S = 15.0
#: a wrong-face episode holds answering and scoring for at most this long after her first line
FACE_HOLD_CAP_S = 60.0
#: a voice or lips line holds one reply, for at most this long after the line
REPLY_WINDOW_S = 8.0
#: the log driver's estimate of how long a line plays (``say`` uses the real end)
LINE_EST_S = 3.0

FACE, LIPS, VOICE = "face", "lips", "voice"
#: the priority order (V1: face mismatch > lips > voice)
KINDS = (FACE, LIPS, VOICE)
BAD = {FACE: "mismatch", VOICE: "mismatch", LIPS: "still"}
OK = "ok"

LINE_FIRST, LINE_REPEAT, LINE_ACK = "first", "repeat", "ack"
LINES = (LINE_FIRST, LINE_REPEAT, LINE_ACK)
MODES = ("log", "say")


@dataclass
class IdentityEpisode:
    """One watcher episode of one kind as Lexy treats it."""

    kind: str
    epoch: int
    number: int
    mode: str
    opened_at: float
    due_at: float
    first_said: bool = False
    speaking: bool = False
    first_line_at: float | None = None
    last_end: float | None = None
    repeat_gap: float = REPEAT_S
    evidence: int = 0
    evidence_at_line: int = 0
    ok_since: float | None = None
    unknown_since: float | None = None
    suspended: float = 0.0
    #: ``suspended`` when her first line started (only time suspended after it extends the cap)
    suspended_at_first: float = 0.0
    #: it ended while her line about it was still playing (that line's end still counts)
    ended_speaking: bool = False
    #: it went on after a long unclear stretch, then: held again only from her next line about it
    hold_waits_since: float | None = None
    suspended_at_wait: float = 0.0
    ended_at: float | None = None
    ended_by: str | None = None
    lines: Counter = field(default_factory=Counter)

    @property
    def open(self) -> bool:
        return self.ended_at is None

    @property
    def episode_id(self) -> str:
        """``id-<kind>-<epoch>-<n>`` (the ``episode_id`` regex of 0219; the ``id-`` prefix is what the
        API's per-kind scoring cap groups on)."""
        return f"id-{self.kind}-{self.epoch}-{self.number}"


@dataclass(frozen=True)
class IdentityLine:
    """A line that is due: ``line`` first|repeat|ack, about ``kinds`` (two or more = combined)."""

    line: str
    kinds: tuple[str, ...]
    episode_id: str
    mode: str

    @property
    def label(self) -> str:
        """The closed word logs and markers carry: the kind, or ``multi``."""
        return self.kinds[0] if len(self.kinds) == 1 else "multi"


def _number_of(ident: Any, kind: str) -> int:
    return int({FACE: ident.fe, VOICE: ident.ve, LIPS: ident.le}[kind])


def _evidence_of(ident: Any, kind: str) -> int:
    if kind == VOICE:
        return int(ident.vn)
    if kind == LIPS:
        return int(ident.ln)
    return 0


class IdentityEpisodes:
    """The decision engine (pure; injected clock values; ``rng`` for the repeat jitter)."""

    def __init__(self, *, rng: random.Random | None = None) -> None:
        self._rng = rng or random.Random()
        #: the state word of each kind in the last packet that carried ``identity``
        self.words: dict[str, str] = {kind: "unknown" for kind in KINDS}
        self.modes: dict[str, str] = {kind: "off" for kind in KINDS}
        self.received_at: float | None = None
        self.episodes: dict[str, IdentityEpisode] = {}
        self._closed: set[tuple[str, int, int]] = set()
        self.opened: Counter = Counter()
        self.fixed_before_line: Counter = Counter()
        self.said: Counter = Counter()
        #: episodes ended, by why (``unknown``, ``rollback``, ``epoch``, ``ack``, ...): the summary
        self.ended: Counter = Counter()
        #: V1: when the candidate's camera or microphone went off (the media pause outranks every
        #: identity line), or None.  While set nothing is due and no timer runs.
        self.media_since: float | None = None
        #: silent ends found by ``refresh`` (unknown too long), read once by ``take_ended``
        self._ended_silently: list[tuple[str, IdentityEpisode]] = []
        #: (kind, epoch, number) -> the episode ``unknown`` ended: continued if it reports bad again
        self._unsettled: dict[tuple[str, int, int], IdentityEpisode] = {}

    # -------------------------------------------------------------------------------- input

    def observe(self, ident: Any, epoch: int | None, now: float) -> list[tuple[str, IdentityEpisode]]:
        """One accepted presence packet (``ident`` None: no ``identity`` in it = all unknown).
        Returns ``(event, episode)`` pairs: ``opened``, ``fixed_before_line``, ``mode_off``."""
        events: list[tuple[str, IdentityEpisode]] = []
        if epoch is not None:
            for kind in KINDS:  # a new watcher epoch starts with no open episode
                ep = self.open_episode(kind)
                if ep is not None and ep.epoch != epoch:
                    self._end(ep, now, "epoch", settled=False)
                    events.append(("epoch", ep))
        if ident is None or epoch is None:
            self.received_at = None
            self.refresh(now)
            return events
        if (
            str(getattr(ident, "tmpl", "")) == "off"
            and all(str(getattr(ident, kind, "unknown")) == "unknown" for kind in KINDS)
        ):
            # The watcher's last word after a rollback: it asserts nothing any more, and nothing
            # carries over it.
            self._unsettled.clear()
            for kind in KINDS:
                ep = self.open_episode(kind)
                if ep is not None:
                    self._end(ep, now, "rollback", settled=False)
                    events.append(("rollback", ep))
        self.received_at = now
        modes = getattr(ident, "modes", None) or {}
        for kind in KINDS:
            self.words[kind] = str(getattr(ident, kind, "unknown"))
            self.modes[kind] = str(modes.get(kind, "off"))
        self.refresh(now)
        for kind in KINDS:
            mode, word = self.modes[kind], self.words[kind]
            ep = self.open_episode(kind)
            if mode not in MODES:
                if ep is not None:
                    self._end(ep, now, "mode_off")
                    events.append(("mode_off", ep))
                continue
            if word == BAD[kind]:
                if ep is None:
                    number = _number_of(ident, kind)
                    if (kind, epoch, number) in self._closed:
                        continue  # that watcher episode was settled already
                    ep = self._unsettled.pop((kind, epoch, number), None)
                    if ep is not None:
                        self._continue(ep, now, mode, _evidence_of(ident, kind))
                        self.episodes[kind] = ep
                        events.append(("continued", ep))
                        continue
                    ep = IdentityEpisode(
                        kind=kind, epoch=epoch, number=number, mode=mode, opened_at=now,
                        due_at=now + FIRST_DELAY_S, repeat_gap=self._gap(),
                        evidence=_evidence_of(ident, kind),
                    )
                    self.episodes[kind] = ep
                    self.opened[kind] += 1
                    events.append(("opened", ep))
                else:
                    ep.ok_since = None
                    ep.evidence = _evidence_of(ident, kind)
            elif word == OK and ep is not None:
                if not ep.first_said and not ep.speaking:
                    self._end(ep, now, "fixed_before_line")
                    self.fixed_before_line[kind] += 1
                    events.append(("fixed_before_line", ep))
                elif ep.ok_since is None:
                    ep.ok_since = now
        return events

    def effective(self, kind: str, now: float) -> str:
        """``bad``, ``ok`` or ``unknown`` for ``kind`` now (no packet for 15 s: unknown)."""
        if self.received_at is None or now - self.received_at > PACKET_SILENCE_S + 1e-9:
            return "unknown"
        word = self.words.get(kind)
        if word == BAD[kind]:
            return "bad"
        return "ok" if word == OK else "unknown"

    def refresh(self, now: float) -> None:
        """Suspend or resume the open episodes' timers as their kinds go in and out of unknown."""
        if self.media_since is not None:
            return  # the media span is counted once, by ``media_resume``
        for kind in KINDS:
            ep = self.open_episode(kind)
            if ep is None:
                continue
            unknown = self.effective(kind, now) == "unknown"
            if unknown and ep.unknown_since is None:
                ep.unknown_since = now
                silent_from = self._silent_from()
                if silent_from is not None:
                    ep.unknown_since = max(ep.opened_at, min(now, silent_from))
            if unknown and now - ep.unknown_since >= PACKET_SILENCE_S - 1e-9:
                # Unknown for the packet-silence limit: the episode ends without a word.
                self._shift(ep, max(0.0, now - ep.unknown_since))
                ep.unknown_since = None
                self._end(ep, now, "unknown", settled=False)
                self._ended_silently.append(("unknown", ep))
                self._unsettled[(ep.kind, ep.epoch, ep.number)] = ep
                while len(self._unsettled) > UNSETTLED_KEEP:
                    self._unsettled.pop(next(iter(self._unsettled)))
                continue
            if not unknown and ep.unknown_since is not None:
                span = max(0.0, now - ep.unknown_since)
                ep.unknown_since = None
                ep.suspended += span
                if ep.last_end is not None:
                    ep.last_end += span
                if not ep.first_said:
                    ep.due_at += span

    def _silent_from(self) -> float | None:
        """When the last packet's words stopped counting (no packet for ``PACKET_SILENCE_S``)."""
        return None if self.received_at is None else self.received_at + PACKET_SILENCE_S

    def take_ended(self) -> list[tuple[str, IdentityEpisode]]:
        """The episodes ``refresh`` ended without a word since the last call (for the log)."""
        ended, self._ended_silently = self._ended_silently, []
        return ended

    def media_suspend(self, now: float) -> None:
        """V1: the candidate's camera or microphone is off (a media pause is due or held): no
        identity line until ``media_resume``; the timers and the 60 s hold cap stop."""
        if self.media_since is not None:
            return
        self.refresh(now)
        for kind in KINDS:  # an unknown span that was open stops here (counted once)
            ep = self.open_episode(kind)
            if ep is not None and ep.unknown_since is not None:
                self._shift(ep, max(0.0, now - ep.unknown_since))
                ep.unknown_since = None
        self.media_since = now

    def media_resume(self, now: float) -> None:
        """The media pause is over: the open episodes' timers and cap resume after the span (no
        burst of queued lines).  Only a packet received after the pause began counts: an older one
        is stale and every kind reads unknown until the next packet."""
        since = self.media_since
        if since is None:
            return
        self.media_since = None
        for kind in KINDS:
            ep = self.open_episode(kind)
            if ep is not None:
                self._shift(ep, max(0.0, now - max(since, ep.opened_at)))
                ep.ok_since = None
        if self.received_at is not None and self.received_at < since - 1e-9:
            self.received_at = None  # stale (from before the pause): unknown until the next packet
        self.refresh(now)

    def _open_span(self, ep: IdentityEpisode, now: float) -> float:
        """The suspended time not yet added to ``ep.suspended`` (an open unknown or media span)."""
        if self.media_since is not None:
            return max(0.0, now - max(self.media_since, ep.opened_at))
        if ep.unknown_since is not None:
            return max(0.0, now - ep.unknown_since)
        return 0.0

    def _cap_end(self, ep: IdentityEpisode, now: float) -> float:
        """When the wrong-face hold of ``ep`` stops: 60 s of hold time after her first line."""
        assert ep.first_line_at is not None
        after = ep.suspended + self._open_span(ep, now) - ep.suspended_at_first
        return ep.first_line_at + FACE_HOLD_CAP_S + max(0.0, after)

    def _continue(self, ep: IdentityEpisode, now: float, mode: str, evidence: int) -> None:
        """The same watcher episode reports bad again after an ``unknown`` end: the episode goes
        on.  The time it was over counts as suspended (no hold time, the repeat timer paused); a
        first line not yet said is due ``FIRST_DELAY_S`` from now.  FACE: so is her next line when
        it was over for a repeat gap or more, and the hold starts with that line, not before."""
        assert ep.ended_at is not None
        start = ep.ended_at
        # An open media pause is shifted by ``media_resume`` from its own start: not twice.
        stop = now if self.media_since is None else min(now, max(self.media_since, start))
        line_ended_since = ep.last_end is not None and ep.last_end > start + 1e-9
        self._shift(ep, max(0.0, stop - start))
        if ep.first_said and (ep.last_end is None or line_ended_since):
            # Her line was still playing at the end: the repeat timer runs from when the
            # episode is live again (its line ended in the gap, or its end never reached it).
            ep.last_end = stop
        if not ep.first_said:
            ep.due_at = now + FIRST_DELAY_S
        elif ep.kind == FACE and stop - start >= ep.repeat_gap - 1e-9:
            ep.last_end = stop + FIRST_DELAY_S - ep.repeat_gap
            if ep.hold_waits_since is None:
                ep.hold_waits_since, ep.suspended_at_wait = stop, ep.suspended
        ep.ended_at = ep.ended_by = None
        ep.ok_since = ep.unknown_since = None
        ep.speaking = False
        ep.mode = mode
        ep.evidence = evidence

    @staticmethod
    def _shift(ep: IdentityEpisode, span: float) -> None:
        ep.suspended += span
        if ep.last_end is not None:
            ep.last_end += span
        if not ep.first_said:
            ep.due_at += span

    def open_episode(self, kind: str) -> IdentityEpisode | None:
        ep = self.episodes.get(kind)
        return ep if ep is not None and ep.open else None

    # ------------------------------------------------------------------------------- decisions

    def due(
        self, now: float, *, mode: str, busy: bool = False, quiet_until: float = 0.0
    ) -> IdentityLine | None:
        """The line due NOW among the open episodes in ``mode`` (``say`` or ``log``), or None."""
        self.refresh(now)
        if self.media_since is not None or now < quiet_until - 1e-9:
            return None
        if any(ep.speaking for ep in self.episodes.values() if ep.open):
            return None
        for kind in KINDS:
            ep = self.open_episode(kind)
            if ep is None or ep.mode != mode:
                continue
            line = self._line_for(ep, now, busy)
            if line is None:
                continue
            kinds = [kind]
            if line == LINE_FIRST:
                for other in KINDS:
                    oep = self.open_episode(other)
                    if (
                        other != kind and oep is not None and oep.mode == mode
                        and not oep.first_said and not oep.speaking
                        and self.effective(other, now) == "bad"
                        and oep.due_at <= now + COMBINE_S + 1e-9
                    ):
                        kinds.append(other)
            if len(kinds) > 1:
                episode_id = f"id-multi-{ep.epoch}-{ep.number}"
            else:
                episode_id = ep.episode_id
            return IdentityLine(line, tuple(kinds), episode_id, mode)
        return None

    def _line_for(self, ep: IdentityEpisode, now: float, busy: bool) -> str | None:
        state = self.effective(ep.kind, now)
        if state == "unknown" or ep.speaking:
            return None
        if not ep.first_said:
            if state != "bad" or now < ep.due_at - 1e-9:
                return None
            if busy and now < ep.due_at + FIRST_WAIT_S - 1e-9:
                return None
            return LINE_FIRST
        if state == "ok":
            if ep.kind == FACE:
                since = ep.ok_since
                if since is None or now - since < BACK_HOLD_S - 1e-9:
                    return None
            return LINE_ACK
        due = self._repeat_due(ep)
        if due is None or now < due - 1e-9:
            return None
        if ep.kind in (VOICE, LIPS) and ep.evidence <= ep.evidence_at_line:
            return None  # decision 4: no fresh evidence, no repeat
        if busy and now < due + FIRST_WAIT_S - 1e-9:
            return None
        return LINE_REPEAT

    def wake_in(self, now: float, *, mode: str, busy: bool = False) -> float | None:
        """Seconds until ``due`` may return a line by time alone (None: nothing scheduled)."""
        if self.media_since is not None:
            return None
        moments: list[float] = []
        for kind in KINDS:
            ep = self.open_episode(kind)
            if ep is None or ep.mode != mode or ep.speaking:
                continue
            state = self.effective(kind, now)
            if state == "unknown":
                if ep.unknown_since is not None:  # the silent end (unknown too long)
                    moments.append(ep.unknown_since + PACKET_SILENCE_S)
                continue
            if not ep.first_said:
                if state == "bad":
                    moments.append(ep.due_at + (FIRST_WAIT_S if busy and now >= ep.due_at else 0.0))
            elif state == "ok":
                if kind == FACE and ep.ok_since is not None:
                    moments.append(ep.ok_since + BACK_HOLD_S)
                else:
                    moments.append(now)
            else:
                due = self._repeat_due(ep)
                if due is None:
                    continue
                if kind in (VOICE, LIPS) and ep.evidence <= ep.evidence_at_line:
                    continue  # waits for a packet, not for time
                moments.append(due + (FIRST_WAIT_S if busy and now >= due else 0.0))
            if self.received_at is not None:
                moments.append(self.received_at + PACKET_SILENCE_S + 0.01)
        if not moments:
            return None
        return max(0.0, min(moments) - now)

    def face_hold_active(self, now: float) -> bool:
        """The wrong-face hold (V7): a ``say`` face episode whose first line was said, still
        ``mismatch``, within ``FACE_HOLD_CAP_S`` of her first line (unknown spans not counted)."""
        ep = self.open_episode(FACE)
        if ep is None or ep.mode != "say" or not ep.first_said or ep.first_line_at is None:
            return False
        if self.media_since is not None or ep.hold_waits_since is not None:
            return False
        if self.effective(FACE, now) != "bad":
            return False
        return now < self._cap_end(ep, now) - 1e-9

    def face_hold_capped(self, now: float) -> bool:
        """True once an open wrong-face episode is past its 60 s hold (turns are answered again)."""
        ep = self.open_episode(FACE)
        if ep is None or ep.first_line_at is None:
            return False
        return now >= self._cap_end(ep, now) - 1e-9

    def active_bad(self, kind: str, now: float) -> bool:
        """An open episode of ``kind`` whose state is the bad one now."""
        return self.open_episode(kind) is not None and self.effective(kind, now) == "bad"

    # ------------------------------------------------------------------------- her lines

    def line_started(self, line: IdentityLine, now: float) -> None:
        for kind in line.kinds:
            ep = self.open_episode(kind)
            if ep is None:
                continue
            ep.speaking = True
            self._hold_from(ep, now)
            ep.lines[line.line] += 1
            ep.evidence_at_line = ep.evidence
            if line.line == LINE_FIRST and not ep.first_said:
                ep.first_said = True
                ep.first_line_at = now
                # Everything suspended up to now (an open span included) never extends the cap.
                ep.suspended_at_first = ep.suspended + self._open_span(ep, now)
        self.said[line.line] += 1

    def line_failed(self, line: IdentityLine, now: float) -> None:
        """Her line could not be started: nothing is marked said; the same line is due again one
        repeat gap from now (a first line stays a first line)."""
        for kind in line.kinds:
            ep = self.open_episode(kind)
            if ep is None or ep.speaking:
                continue
            gap = self._gap()
            if ep.first_said:
                ep.last_end, ep.repeat_gap = now, gap
            else:
                ep.due_at = now + gap

    def line_ended(self, line: IdentityLine, now: float) -> None:
        for kind in line.kinds:
            ep = self.open_episode(kind)
            if ep is None:
                # Ended (``unknown``) while this line played: the episode waiting in the ledger
                # measures its next repeat from when the line really ended.
                for kept in self._unsettled.values():
                    if kept.kind == kind and kept.ended_speaking:
                        kept.ended_speaking = False
                        kept.last_end = now
                        kept.repeat_gap = self._gap()
                continue
            ep.speaking = False
            self._hold_from(ep, now)
            ep.last_end = now
            ep.repeat_gap = self._gap()
            if line.line == LINE_ACK:
                self._end(ep, now, "ack")

    def end_all(self, now: float, ended_by: str) -> None:
        """Every open episode ends without a line (the close, a failure)."""
        for kind in KINDS:
            ep = self.open_episode(kind)
            if ep is not None:
                self._end(ep, now, ended_by)

    # ------------------------------------------------------------------------------ helpers

    def _hold_from(self, ep: IdentityEpisode, now: float) -> None:
        """The hold that waited for her line starts: the wait is not charged to its 60 s (what was
        suspended during the wait is counted already)."""
        if ep.hold_waits_since is not None:
            counted = ep.suspended + self._open_span(ep, now) - ep.suspended_at_wait
            ep.suspended += max(0.0, now - ep.hold_waits_since - counted)
            ep.hold_waits_since = None

    def _end(self, ep: IdentityEpisode, now: float, ended_by: str, *, settled: bool = True) -> None:
        """End ``ep``.  ``settled``: that watcher episode never opens again (thanks, fixed, mode
        off, close, error); an episode that ended because the watcher stopped asserting it (unknown
        too long, rollback, a new epoch) may open again if the same number reports bad later."""
        ep.ended_speaking = ep.speaking
        ep.speaking = False
        ep.ended_at = now
        self.ended[ended_by] += 1
        ep.ended_by = ended_by
        ep.unknown_since = None
        if settled:
            self._closed.add((ep.kind, ep.epoch, ep.number))

    @staticmethod
    def _repeat_due(ep: IdentityEpisode) -> float | None:
        return None if ep.last_end is None else ep.last_end + ep.repeat_gap

    def _gap(self) -> float:
        return REPEAT_S + self._rng.uniform(-REPEAT_JITTER_S, REPEAT_JITTER_S)


__all__ = [
    "BACK_HOLD_S", "BAD", "COMBINE_S", "FACE", "FACE_HOLD_CAP_S", "FIRST_DELAY_S", "FIRST_WAIT_S",
    "IdentityEpisode", "IdentityEpisodes", "IdentityLine", "KINDS", "LINE_ACK", "LINE_EST_S",
    "LINE_FIRST", "LINE_REPEAT", "LINES", "LIPS", "MODES", "OTHER_LINE_GAP_S", "PACKET_SILENCE_S",
    "REPEAT_JITTER_S", "REPEAT_S", "REPLY_WINDOW_S", "VOICE",
]
