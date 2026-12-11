"""Who is the candidate: the sticky rule of design section 2 (MUST 1).

Pure state machine over participant events and media presence, on Recall's absolute clock. No I/O.

Before anyone is established, ``pre_enrolment_candidate`` is a port of ``r1MeetMediaCandidate``
(``app/api/src/lib/r1/meet/media.ts``) with the same cases: one human present -> that human;
otherwise the single non-host present; otherwise unknown. The first id that rule returns for 10
continuous seconds becomes ``candidate`` (``decided_by=rule``) and stays the candidate while
present. Anyone else who joins is ``other`` (``host`` when Recall says so). When the candidate's id
has left and a new non-bot human id appears, that id is ``provisional``: every check runs on it,
and the face/voice rejoin decision is a later task behind ``RejoinDecider`` (undecided for now).
When nobody can ever be established, ``candidate_unclear`` opens after the same 10 s and every
non-host guest is analysed as ``provisional``.

Task B4 (independent review H1, H2), the scenarios are tests in ``tests/test_b4_identity.py``:

- Nobody is established while the bot's own participant id is unknown (bind may carry
  ``bot_participant_id: null`` early, and Recall does not mark its own bot in participant events):
  the bot joins about two minutes before the slot and would otherwise be the only "human" for more
  than 10 s. ``candidate_unclear`` does not open while the bot's id is unknown either (the bot would
  count as a second guest). A candidate also needs media of its own (video or audio) first.
- When the bot's id becomes known (a re-bind), its join is removed from the history; if a map row had
  made it the candidate, the tracker takes that back (a corrected ``other`` row for the bot, every
  role it assigned dropped) and establishes again (``BotCorrection``).
- A candidate who rejoins under a new id BEFORE the old id leaves (common in Meet) is first
  ``other``; when the old id then leaves, every non-host ``other`` that arrived within
  ``REJOIN_LOOKBACK_MS`` before the leave becomes ``provisional`` (a corrected map row), so the
  face and voice comparison decides. If the candidate's id stays gone for ``REJOIN_FALLBACK_MS``
  and no provisional id is present, every remaining non-host ``other`` becomes ``provisional`` too.

The face/voice rejoin decision itself lives in ``continuity.IdentityHub`` (task B2); when it finds a
match it calls ``decide_rejoin`` and the id becomes the candidate with ``decided_by`` face or voice.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Literal, Protocol

from .contracts import CandidateMapRow

ESTABLISH_MS = 10_000
UNCLEAR_MS = 10_000
MAX_EVENTS = 2000
#: an ``other`` that arrived this long before the candidate's id left may be the candidate's rejoin
REJOIN_LOOKBACK_MS = 120_000
#: after the candidate's id has been gone this long with no provisional id, every non-host other
#: still present is compared with the baseline
REJOIN_FALLBACK_MS = 60_000


@dataclass(frozen=True)
class ParticipantEvent:
    type: Literal["join", "leave"]
    participant_id: int | None
    is_host: bool | None = None


def pre_enrolment_candidate(events: Sequence[ParticipantEvent], bot_participant_id: int | None) -> int | None:
    """Port of ``r1MeetMediaCandidate``. ``events`` are NEWEST FIRST, like the API's rows."""
    net: dict[int, int] = {}
    host: dict[int, bool] = {}
    for event in events:
        pid = event.participant_id
        if pid is None or pid == bot_participant_id:
            continue
        net[pid] = net.get(pid, 0) + (1 if event.type == "join" else -1)
        if event.type == "join" and pid not in host:
            host[pid] = event.is_host is True
    present = [pid for pid, count in net.items() if count > 0]
    if len(present) == 1:
        return present[0]
    if not present:
        return None
    guests = [pid for pid in present if host.get(pid) is not True]
    return guests[0] if len(guests) == 1 else None


class RejoinDecider(Protocol):
    """Face and voice similarity for a provisional id (a later task). Returns a role decision."""

    def decide(self, participant_id: int) -> Literal["undecided", "candidate", "differs"]: ...


class UndecidedRejoin:
    def decide(self, participant_id: int) -> Literal["undecided", "candidate", "differs"]:
        return "undecided"


@dataclass(frozen=True)
class MapWrite:
    participant_id: int
    role: str
    decided_by: str
    at_ms: int


@dataclass(frozen=True)
class BotCorrection:
    """The bot's id became known after the bot had been taken for the candidate (H2): the call's
    identity state for that id is void (the pipeline drops it and restarts enrolment)."""

    participant_id: int
    t_ms: int


@dataclass(frozen=True)
class Reclassified:
    """An ``other`` became ``provisional`` (H1): any episode raised for it as an other ends."""

    participant_id: int
    t_ms: int


@dataclass(frozen=True)
class UnclearChange:
    kind: Literal["start", "end"]
    t_ms: int
    participant_id: int | None
    humans: int
    guests: int


class CandidateTracker:
    def __init__(self, *, rejoin: RejoinDecider | None = None) -> None:
        self._events: list[ParticipantEvent] = []  # oldest first; reversed for the ported rule
        self._present: dict[int, bool] = {}  # id -> is_host
        self._roles: dict[int, str] = {}
        self._bot_ids: set[int] = set()
        self.bot_participant_id: int | None = None
        self.candidate_id: int | None = None
        self.established_at_ms: int | None = None
        self._pending: tuple[int, int] | None = None  # (id, since)
        self._ambiguous_since: int | None = None
        self._ambiguous_ms_total = 0
        self._ambiguous_mark: int | None = None
        self.unclear_open = False
        self._candidate_left = False
        self._candidate_left_at: int | None = None
        self._fallback_done = False
        self._joined_at: dict[int, int] = {}
        #: ids that sent media of their own (video or audio): only they can be established
        self._media_seen: set[int] = set()
        self._rejoin = rejoin or UndecidedRejoin()

    # ── inputs ──────────────────────────────────────────────────────────

    def load_map(self, rows: Iterable[CandidateMapRow]) -> None:
        """The API's map from bind (append-only; the latest row per participant wins)."""
        latest: dict[int, CandidateMapRow] = {}
        for row in rows:
            prev = latest.get(row.participant_id)
            if prev is None or row.at_ms >= prev.at_ms:
                latest[row.participant_id] = row
        for pid, row in latest.items():
            self._roles[pid] = row.role
        candidates = [row for row in latest.values() if row.role == "candidate"]
        if candidates:
            newest = max(candidates, key=lambda r: r.at_ms)
            self.candidate_id = newest.participant_id
            self.established_at_ms = newest.at_ms

    @property
    def bot_known(self) -> bool:
        return self.bot_participant_id is not None

    def set_bot_participant(self, pid: int | None, t_ms: int = 0) -> list[object]:
        """The bot's own participant id (bind or re-bind). Returns map corrections (H2)."""
        if pid is None or pid == self.bot_participant_id:
            return []
        self.bot_participant_id = pid
        self._bot_ids.add(pid)
        self._present.pop(pid, None)
        self._media_seen.discard(pid)
        self._joined_at.pop(pid, None)
        self._events = [e for e in self._events if e.participant_id != pid]
        if self._pending is not None and self._pending[0] == pid:
            self._pending = None
        if self._ambiguous_since is not None:
            # the ambiguity clock restarts now that the bot can be told apart (its time still counts)
            self._ambiguous_since = max(self._ambiguous_since, t_ms)
        out: list[object] = []
        if self.candidate_id == pid:
            # The bot had been taken for the candidate: take it back and decide again.
            self.candidate_id = None
            self.established_at_ms = None
            self._candidate_left = False
            self._candidate_left_at = None
            for other, role in list(self._roles.items()):
                if role in ("other", "host", "provisional"):
                    del self._roles[other]
            self._roles[pid] = "other"
            out.append(MapWrite(pid, "other", "rule", t_ms))
            out.append(BotCorrection(pid, t_ms))
        else:
            self._roles.pop(pid, None)
        out.extend(self.tick(t_ms))
        return out

    def _remember(self, event: ParticipantEvent) -> None:
        self._events.append(event)
        if len(self._events) > MAX_EVENTS:
            del self._events[: len(self._events) - MAX_EVENTS]

    def on_join(self, pid: int | None, is_host: bool | None, is_bot: bool | None, t_ms: int) -> list[object]:
        if pid is None or is_bot is True:
            if pid is not None:
                self._bot_ids.add(pid)
            return self.tick(t_ms)
        if pid in self._bot_ids:
            return self.tick(t_ms)
        self._remember(ParticipantEvent("join", pid, is_host))
        self._present[pid] = is_host is True
        self._joined_at[pid] = t_ms
        return self._after_arrival(pid, t_ms)

    def on_leave(self, pid: int | None, t_ms: int) -> list[object]:
        if pid is None or pid in self._bot_ids:
            return self.tick(t_ms)
        self._remember(ParticipantEvent("leave", pid))
        self._present.pop(pid, None)
        self._joined_at.pop(pid, None)
        out: list[object] = []
        if pid == self.candidate_id:
            self._candidate_left = True
            self._candidate_left_at = t_ms
            self._fallback_done = False
            # H1: the candidate may already be back under a new id that joined before this leave.
            recent = [
                p
                for p, is_host in self._present.items()
                if not is_host and self._roles.get(p) == "other" and self._joined_at.get(p, t_ms) >= t_ms - REJOIN_LOOKBACK_MS
            ]
            out.extend(self._make_provisional(sorted(recent), t_ms))
        if self._pending and self._pending[0] == pid:
            self._pending = None
        out.extend(self.tick(t_ms))
        return out

    def _make_provisional(self, pids: list[int], t_ms: int) -> list[object]:
        out: list[object] = []
        for p in pids:
            self._roles[p] = "provisional"
            out.append(MapWrite(p, "provisional", "rule", t_ms))
            out.append(Reclassified(p, t_ms))
        return out

    def on_media(self, pid: int | None, is_host: bool | None, kind: Literal["video", "audio"], t_ms: int) -> list[object]:
        """Media implies presence (needed after a reconnect, when the joins happened earlier).

        Video from any non-bot id counts. Audio counts only for an id the map already knows, so the
        bot's own audio stream (when Recall sends one before the bot's id is known) cannot be taken
        for a human.
        """
        if pid is None or pid in self._bot_ids:
            return []
        self._media_seen.add(pid)
        if pid in self._present:
            return []
        if kind == "audio" and pid not in self._roles:
            return []
        self._remember(ParticipantEvent("join", pid, is_host))
        self._present[pid] = is_host is True
        self._joined_at[pid] = t_ms
        return self._after_arrival(pid, t_ms)

    def _after_arrival(self, pid: int, t_ms: int) -> list[object]:
        out: list[object] = []
        if self.candidate_id is not None and pid != self.candidate_id and pid not in self._roles:
            if not self._candidate_present() and not self._present.get(pid):
                # The candidate's id is gone and a new guest appears: provisional until face/voice decide.
                # (A meeting host is never the candidate, who joins as a guest; a host stays `host`.)
                self._roles[pid] = "provisional"
                out.append(MapWrite(pid, "provisional", "rule", t_ms))
                decision = self._rejoin.decide(pid)
                if decision == "candidate":
                    out.extend(self._establish(pid, t_ms, "face"))
            else:
                role = "host" if self._present.get(pid) else "other"
                self._roles[pid] = role
                out.append(MapWrite(pid, role, "rule", t_ms))
        elif pid == self.candidate_id:
            self._candidate_left = False
            self._candidate_left_at = None
        out.extend(self.tick(t_ms))
        return out

    def _candidate_present(self) -> bool:
        return self.candidate_id is not None and self.candidate_id in self._present

    def _establish(self, pid: int, t_ms: int, decided_by: str) -> list[object]:
        self.candidate_id = pid
        self.established_at_ms = t_ms
        self._roles[pid] = "candidate"
        self._candidate_left = False
        self._candidate_left_at = None
        out: list[object] = [MapWrite(pid, "candidate", decided_by, t_ms)]
        # Everyone else present now has a role too.
        for other, is_host in self._present.items():
            if other != pid and self._roles.get(other) not in ("other", "host"):
                role = "host" if is_host else "other"
                self._roles[other] = role
                out.append(MapWrite(other, role, "rule", t_ms))
        return out

    def decide_rejoin(self, pid: int, decided_by: str, t_ms: int) -> list[object]:
        """A provisional id matched the baseline by face or voice: it becomes the candidate."""
        if self._roles.get(pid) != "provisional" or pid not in self._present or pid == self.candidate_id:
            return []
        return self._establish(pid, t_ms, decided_by)

    def provisional_ids(self) -> set[int]:
        return {p for p, r in self._roles.items() if r == "provisional"}

    def tick(self, t_ms: int) -> list[object]:
        out: list[object] = []
        humans = len(self._present)
        if self.candidate_id is None:
            pick = pre_enrolment_candidate(list(reversed(self._events)), self.bot_participant_id)
            if pick is not None and pick in self._present:
                if self._pending is None or self._pending[0] != pick:
                    self._pending = (pick, t_ms)
                elif t_ms - self._pending[1] >= ESTABLISH_MS and self.bot_known and pick in self._media_seen:
                    # H2: never while the bot's own id is unknown (the bot may be the one "human"),
                    # and never an id without media of its own
                    out.extend(self._establish(pick, t_ms, "rule"))
                    self._pending = None
            else:
                self._pending = None
        elif (
            self._candidate_left_at is not None
            and not self._fallback_done
            and not self._candidate_present()
            and t_ms - self._candidate_left_at >= REJOIN_FALLBACK_MS
        ):
            self._fallback_done = True
            if not any(self._roles.get(p) == "provisional" for p in self._present):
                rest = [p for p, is_host in self._present.items() if not is_host and self._roles.get(p) == "other"]
                out.extend(self._make_provisional(sorted(rest), t_ms))
        # Ambiguity: humans are present and no candidate can be told (or the bot's id is unknown,
        # so nobody may be established yet).
        ambiguous = self.candidate_id is None and humans > 0 and (self._pending is None or not self.bot_known)
        if ambiguous:
            if self._ambiguous_since is None:
                self._ambiguous_since = t_ms
                self._ambiguous_mark = t_ms
            if self._ambiguous_mark is not None and t_ms > self._ambiguous_mark:
                self._ambiguous_ms_total += t_ms - self._ambiguous_mark
                self._ambiguous_mark = t_ms
            if not self.unclear_open and self.bot_known and self._pending is None and t_ms - self._ambiguous_since >= UNCLEAR_MS:
                self.unclear_open = True
                guests = [p for p, h in self._present.items() if not h]
                out.append(UnclearChange("start", self._ambiguous_since, min(guests or list(self._present)), humans, len(guests)))
        else:
            if self._ambiguous_mark is not None and t_ms > self._ambiguous_mark:
                self._ambiguous_ms_total += t_ms - self._ambiguous_mark
            self._ambiguous_since = None
            self._ambiguous_mark = None
            if self.unclear_open:
                self.unclear_open = False
                guests = [p for p, h in self._present.items() if not h]
                out.append(UnclearChange("end", t_ms, None, humans, len(guests)))
        return out

    # ── queries ─────────────────────────────────────────────────────────

    def role_of(self, pid: int) -> str | None:
        if pid in self._bot_ids:
            return None
        if pid == self.candidate_id:
            return "candidate"
        role = self._roles.get(pid)
        if role is not None:
            return role
        if self.candidate_id is None and pid in self._present:
            return "provisional"  # analysed while nobody is established
        return None

    def analysis_targets(self) -> set[int]:
        """Participants whose camera and voice the visual rules watch.

        Nobody while no candidate is established AND the bot's own id is unknown (H2): the bot's
        tile (Lexy, no face) would otherwise be watched as a provisional guest and raise flags."""
        if self.candidate_id is None:
            if not self.bot_known:
                return set()
            guests = {p for p, h in self._present.items() if not h}
            if self._pending is not None:
                return {self._pending[0]}
            return guests or set(self._present)
        targets = {self.candidate_id} if self._candidate_present() else set()
        targets |= {p for p, r in self._roles.items() if r == "provisional" and p in self._present}
        return targets

    def others_present(self) -> set[int]:
        return {p for p in self._present if self._roles.get(p) in ("other", "host")}

    def is_bot(self, pid: int | None) -> bool:
        return pid is not None and pid in self._bot_ids

    def present(self) -> set[int]:
        return set(self._present)

    @property
    def ambiguous_ms(self) -> int:
        return self._ambiguous_ms_total
