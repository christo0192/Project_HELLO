"""M036 S22: answer integrity for the phone boundary commit (PHONE_ANSWER_ASSEMBLY).

Behind ``PHONE_ANSWER_ASSEMBLY`` and the M036 master ``PHONE_M036_BUNDLE``, and
effective only with S01 (``PHONE_INTERRUPTED_CREDIT_GUARD``), whose carried
continuation and commit-read latch it builds on. Off (either switch, or S01
off): nothing here is constructed and every request byte is as before.

What it adds, in its smallest safe form (no new wait anywhere):

* One SEAL per question key per call leg. The first time a boundary commit
  reads an answer, the exact payload it sends (source event id, turns, covered
  keys, disposition, plan index) is frozen. Every later attempt for that key in
  the same leg (a retry after an ambiguous failure, a duplicate snapshot, the
  S13 terminal flush) sends exactly those bytes under exactly that id, so a
  source event id is never reused with changed content. Once the server has
  applied it, a later attempt makes no request at all, so the cursor advances
  exactly once per committed answer.
* EXPLICIT PROVENANCE for carried words. Words that continue an answer whose
  commit has already read its text ride the next boundary that commits (S01).
  Which answer they continue is now written into that boundary's source event
  id (the only free-form, worker-written column the API reads; 0086 stores no
  other field the worker controls):

      q:<key>:cv1:<own plan index>:<owner plan indexes, dot-separated>

  A boundary with no carried turns keeps ``q:<key>`` exactly. The API's
  carried-answer credit reads the owners from the marker instead of guessing
  from the row shape.

Pure: no asyncio, no clock, no I/O.
"""

from __future__ import annotations

import copy
import itertools
import os
import re
from dataclasses import dataclass, field
from typing import Any, Iterable

import phone_m036_bundle

FLAG = "PHONE_ANSWER_ASSEMBLY"


def answer_assembly_enabled() -> bool:
    """Phone-only and dark unless both literal switches are ON."""
    master_on = phone_m036_bundle.master_on()
    child_on = (os.getenv("PHONE_ANSWER_ASSEMBLY") or "").strip().lower() == "on"
    return master_on and child_on


def inert_reason(*, credit_guard: bool) -> str | None:
    """Why the switch, although ON, changes nothing (None: it is effective)."""
    if not credit_guard:
        return "requires_s01"
    return None


#: Provenance marker version, in the source event id.
MARKER = "cv1"
#: Owners per marker. Equal to the worker's carried-turn cap
#: (``agent.PHONE_CARRIED_TURNS_CAP``; pinned by a test).
MAX_OWNERS = 4
#: Plan indexes are written with at most four digits.
MAX_INDEX = 9999
#: The RPC / API source event id shape (0044, phone-worker.ts).
SOURCE_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,200}$")
#: 0086 writes each volunteered-coverage row as
#: ``left(<source> || ':coverage:' || md5(<key>), 200)``. A marked id stays short
#: enough that this suffix is never truncated (so two coverage rows of one
#: boundary can never collide).
COVERAGE_SUFFIX_LEN = len(":coverage:") + 32
MAX_MARKED_LEN = 200 - COVERAGE_SUFFIX_LEN

_MARKED_RE = re.compile(
    r"^q:(?P<key>.+):" + MARKER + r":(?P<own>\d{1,4}):(?P<owners>\d{1,4}(?:\.\d{1,4}){0,3})$"
)


def provenance_source_event_id(
    base: str, own_index: int, owner_indexes: Iterable[Any],
) -> str:
    """The wire source event id of a boundary that carries continuation turns.

    ``base`` is ``q:<key>`` (``phone.plan_source_event_id``). Owners are the plan
    indexes of the answers the carried turns continue (the boundary's own index
    when the words are its own evidence). Without a valid owner, or when the
    marked id would not fit, ``base`` is returned unchanged (the API then keeps
    its inherited shape inference for that row)."""
    if not isinstance(base, str) or not base.startswith("q:"):
        return base
    if not isinstance(own_index, int) or isinstance(own_index, bool) or not 0 <= own_index <= MAX_INDEX:
        return base
    owners = sorted({
        int(i) for i in owner_indexes
        if isinstance(i, int) and not isinstance(i, bool) and 0 <= i <= MAX_INDEX
    })
    if not owners or len(owners) > MAX_OWNERS:
        return base
    wire = f"{base}:{MARKER}:{own_index}:{'.'.join(str(i) for i in owners)}"
    if len(wire) > MAX_MARKED_LEN or not SOURCE_ID_RE.match(wire):
        return base
    return wire


def provenance_unfit(base: Any, owner_indexes: Iterable[Any], wire: Any) -> bool:
    """True when carried words had owners but the marked id could not be built
    (too many owners, a long key, a bad index), so the boundary went out under
    the bare ``base`` id and the API falls back to its shape inference."""
    return wire == base and any(
        isinstance(i, int) and not isinstance(i, bool) for i in owner_indexes
    )


def parse_provenance(
    source_event_id: Any, question_key: Any, question_index: Any,
) -> tuple[int, ...] | None:
    """The owner plan indexes a marked source event id names.

    None: the id carries no marker (an unmarked row). ``()``: a marker that
    fails its self-check (own index differs, key differs when one is given,
    or a bad shape): no owner may be credited from it (fail closed). Mirrors
    the API's ``carriedAnswerOwners`` parse (whose read selects no key)."""
    if not isinstance(source_event_id, str) or f":{MARKER}:" not in source_event_id:
        return None
    match = _MARKED_RE.match(source_event_id)
    if (
        match is None
        or (isinstance(question_key, str) and match.group("key") != question_key)
        or not isinstance(question_index, int)
        or isinstance(question_index, bool)
        or int(match.group("own")) != question_index
    ):
        return ()
    return tuple(int(i) for i in match.group("owners").split("."))


_LEGS = itertools.count(1)


@dataclass(frozen=True)
class SealedBoundary:
    """The exact commit payload of one question key in one call leg."""

    leg: int
    question_key: str
    exchange_id: Any
    revision: Any
    expected_index: int
    source_event_id: str
    turns: tuple[dict[str, Any], ...]
    covered: tuple[str, ...]
    disposition: Any

    def turns_payload(self) -> list[dict[str, Any]]:
        """A fresh copy of the sealed turns (the caller may not mutate the seal)."""
        return [dict(turn) for turn in self.turns]


@dataclass
class AnswerSeals:
    """One leg's seals, by question key. Written only by the boundary commit."""

    leg: int = field(default_factory=lambda: next(_LEGS))
    _sealed: dict[str, SealedBoundary] = field(default_factory=dict)
    _committed: set[str] = field(default_factory=set)
    _in_flight: dict[str, int] = field(default_factory=dict)
    counters: dict[str, int] = field(default_factory=lambda: {
        "sealed": 0, "reused": 0, "already_committed": 0, "committed": 0,
    })

    def sealed(self, question_key: Any) -> SealedBoundary | None:
        return self._sealed.get(question_key) if isinstance(question_key, str) else None

    def committed(self, question_key: Any) -> bool:
        return isinstance(question_key, str) and question_key in self._committed

    def begin_attempt(self, question_key: str) -> None:
        """A sealed request for ``question_key`` is about to be sent."""
        self._in_flight[question_key] = self._in_flight.get(question_key, 0) + 1

    def end_attempt(self, question_key: str) -> None:
        """That request returned or raised (always paired with begin)."""
        left = self._in_flight.get(question_key, 0) - 1
        if left > 0:
            self._in_flight[question_key] = left
        else:
            self._in_flight.pop(question_key, None)

    def holds(self, question_key: Any) -> bool:
        """The sealed answer of ``question_key`` is applied, or a request for it
        is still in flight (it will advance unless that request fails). False
        once every attempt has failed: the key is then still current."""
        return isinstance(question_key, str) and (
            question_key in self._committed or self._in_flight.get(question_key, 0) > 0
        )

    def seal(
        self, question_key: str, *, exchange_id: Any, revision: Any,
        expected_index: int, source_event_id: str, turns: Iterable[dict[str, Any]],
        covered: Iterable[str], disposition: Any,
    ) -> SealedBoundary:
        """Freeze the payload of ``question_key`` (first call wins; a second
        call returns the existing seal unchanged)."""
        existing = self._sealed.get(question_key)
        if existing is not None:
            return existing
        sealed = SealedBoundary(
            leg=self.leg, question_key=question_key, exchange_id=exchange_id,
            revision=revision, expected_index=int(expected_index),
            source_event_id=str(source_event_id),
            turns=tuple(copy.deepcopy(dict(turn)) for turn in turns),
            covered=tuple(str(key) for key in covered), disposition=disposition,
        )
        self._sealed[question_key] = sealed
        self.counters["sealed"] += 1
        return sealed

    def note_reused(self) -> None:
        self.counters["reused"] += 1

    def note_already_committed(self) -> None:
        self.counters["already_committed"] += 1

    def mark_committed(self, question_key: str) -> None:
        if question_key not in self._committed:
            self._committed.add(question_key)
            self.counters["committed"] += 1
