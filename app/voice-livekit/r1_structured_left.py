"""Structured Lexy bots: the candidate left the Meet call (owner call 2026-12-28).

The worker's participant is the bridge page, and it stays when the candidate leaves Google Meet, so she
went on asking an empty room.  The API replays the call's join and leave events and writes one attribute
on the bridge participant (``lib/r1/meet/candidate-presence.ts``): ``r1_meet_candidate`` = ``left:<ms>``
once nobody who may be the candidate is in the call, or ``in:<ms>``.  The newest ``<ms>`` wins, a tie
goes to ``in``.  No switch, and it does not depend on the media or integrity switches.

``left`` is then handled exactly as a candidate who lost the connection: what she is saying is cut, the
phase pauses, the rejoin grace runs (counted from the leave), then ``L-REJOIN`` and the open question
once more, or the ``candidate_left`` end.  Once the interview has ended nothing is cut: the closing is
always said.

Missing a real leave is acceptable, stopping an interview with the candidate there is not: speech that
STARTS after ``left`` arrived and brings a transcript means somebody is there.  The last words of a
candidate who has just left (a late final or commit) do not.

``CandidateLeft`` is mixed into ``R1StructuredInterview`` in front of ``R1Interview``; the role-play
never reads the attribute.
"""
from __future__ import annotations

import asyncio
import contextlib
import re
import time
from collections.abc import Mapping
from typing import Any

from observability import StructuredLogger

_log = StructuredLogger("r1")

# Same name as ``R1_MEET_CANDIDATE_ATTRIBUTE`` in the API.
CANDIDATE_ATTRIBUTE = "r1_meet_candidate"
_VALUE = re.compile(r"(in|left):(\d{1,15})")
# How long ago the leave may be taken to have happened: the push is a second or two behind Recall.
LEAVE_AGE_MAX_SECONDS = 10.0


def parse_candidate_state(attributes: Any) -> tuple[str, int] | None:
    """``("left" | "in", ms)`` of the attribute, or None when it is missing or malformed."""
    value = attributes.get(CANDIDATE_ATTRIBUTE) if isinstance(attributes, Mapping) else None
    match = _VALUE.fullmatch(value) if isinstance(value, str) else None
    return (match[1], int(match[2])) if match else None


class CandidateLeft:
    """The mixin (see the module docstring).  Every name it adds starts with ``_left``."""

    def _left_init(self) -> None:
        self._left_since: float | None = None  # loop time of the leave; None = not known to have left
        self._left_newest = -1  # the newest <ms> read
        self._left_spoke = False  # speech began after ``left`` arrived
        self._left_bridge = False  # the bridge itself is in the room
        self._left_waiting = False  # the driver is inside ``_handle_disconnect``
        self._left_stop: str | None = None  # the end decided while an opening line waited

    def _left_out(self) -> bool:
        return self._left_since is not None

    # ------------------------------------------------------------------ the attribute

    def wire_events(self) -> None:
        super().wire_events()  # type: ignore[misc]
        room_on = getattr(getattr(self.ctx, "room", None), "on", None)  # type: ignore[attr-defined]
        if self._meet is not None and callable(room_on):  # type: ignore[attr-defined]
            room_on("participant_attributes_changed", self._on_left_attributes_changed)

    def _on_left_attributes_changed(self, *args: Any) -> None:
        """``participant_attributes_changed(changed_attributes, participant)``."""
        self._left_note(args[-1] if args else None)

    def _on_participant_connected(self, participant: Any) -> None:
        departed = self._candidate_departed  # type: ignore[attr-defined]
        super()._on_participant_connected(participant)  # type: ignore[misc]
        if not self._candidate_matches(participant):  # type: ignore[attr-defined]
            return
        self._left_bridge = True
        self._left_note(participant)
        if self._left_out():
            # The bridge page reconnected; that says nothing about the candidate.
            self._candidate_present = False
            self._candidate_departed = self._candidate_departed or departed  # type: ignore[has-type]

    def _on_participant_disconnected(self, participant: Any) -> None:
        if self._candidate_matches(participant):  # type: ignore[attr-defined]
            self._left_bridge = False
        super()._on_participant_disconnected(participant)  # type: ignore[misc]

    def _left_note(self, participant: Any) -> None:
        meet = self._meet  # type: ignore[attr-defined]
        if meet is None or getattr(participant, "identity", None) != meet.candidate_identity:
            return
        read = parse_candidate_state(getattr(participant, "attributes", None))
        if read is None:
            return
        state, at_ms = read
        if at_ms < self._left_newest or (at_ms == self._left_newest and not (state == "in" and self._left_out())):
            return  # a tie goes to ``in``: a rejoin whose row came after the leave's carries its time
        self._left_newest = at_ms
        if state == "in":
            self._left_back("in")
        elif not self._left_out():
            self._left_gone(at_ms)

    def _left_gone(self, at_ms: int) -> None:
        conductor = self._conductor  # type: ignore[attr-defined]
        if self._exiting or (conductor is not None and conductor.finished):  # type: ignore[attr-defined]
            return  # the closing is said in full, whoever is there
        age = min(LEAVE_AGE_MAX_SECONDS, max(0.0, time.time() - at_ms / 1000.0))
        self._left_since = asyncio.get_running_loop().time() - age
        self._left_spoke = False
        self._candidate_present = False
        self._candidate_departed = True
        self._integrity_note_pause()  # type: ignore[attr-defined]
        _log.info("unknown_event", error_type="r1_structured_candidate", error_category="left",
                  duration_sec=round(age, 1))
        with contextlib.suppress(Exception):  # nothing more is said to an empty room
            cut = self.session.interrupt(force=True)  # type: ignore[attr-defined]
            if asyncio.iscoroutine(cut):
                self._spawn(cut)  # type: ignore[attr-defined]
        self._wake()  # type: ignore[attr-defined]

    def _left_back(self, why: str) -> None:
        if not self._left_out():
            return
        self._left_since = None
        self._candidate_present = self._left_bridge
        if self._left_waiting and self._candidate_present:
            self._candidate_departed = False  # this wait ends now: not a second departure
        _log.info("unknown_event", error_type="r1_structured_candidate", error_category=why)
        self._wake()  # type: ignore[attr-defined]

    # ------------------------------------------------------------------ somebody is there after all

    def _on_user_state_changed(self, event: Any) -> None:
        was_speaking = self._user_state == "speaking"  # type: ignore[attr-defined]
        super()._on_user_state_changed(event)  # type: ignore[misc]
        if self._left_out() and self._user_state == "speaking" and not was_speaking:  # type: ignore[attr-defined]
            self._left_spoke = True

    def _on_user_input_transcribed(self, event: Any) -> None:
        super()._on_user_input_transcribed(event)  # type: ignore[misc]
        if self._left_out() and self._left_spoke and getattr(event, "is_final", False) \
                and str(getattr(event, "transcript", "") or "").strip():
            self._left_back("speech")

    # ------------------------------------------------------------------ the wait

    async def _handle_disconnect(self) -> str | None:
        self._left_waiting = True
        try:
            return await super()._handle_disconnect()  # type: ignore[misc]
        finally:
            self._left_waiting = False

    async def _wait_for_candidate(self, timeout: float) -> bool:
        if self._left_waiting and self._left_since is not None:
            timeout -= asyncio.get_running_loop().time() - self._left_since  # counted from the leave
        return await super()._wait_for_candidate(max(0.0, timeout))  # type: ignore[misc]

    async def _say_opening_extra(self, text: str, marker: str, *, interruptible: bool) -> None:
        """The opening says its lines one after another without looking up: wait here."""
        if await self._left_opening_wait():
            await super()._say_opening_extra(text, marker, interruptible=interruptible)  # type: ignore[misc]

    async def _left_opening_wait(self) -> bool:
        """Before an opening line: False when the interview ends instead."""
        if self._left_out() and self._candidate_departed:
            self._left_stop = await self._handle_attention()  # type: ignore[attr-defined]
        return self._left_stop is None

    def _stop_outcome(self) -> str | None:
        return super()._stop_outcome() or self._left_stop  # type: ignore[misc]
