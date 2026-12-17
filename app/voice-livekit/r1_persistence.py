"""Additive persistence for R1; the phone writer and its insert shape stay untouched.

PR-3 introduces the ``/api/internal/r1/attempt-outcome`` endpoint.  Until then
the worker deliberately treats its 404 as a logged, non-fatal compatibility
condition: terminal session settlement must never depend on a newer API route.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable
from urllib.error import HTTPError

import persistence
from observability import StructuredLogger
from r1_context import R1ContextError, _request_json

# Plan section 9 fence 10: StructuredLogger only (its allowlist and secret scan drop
# anything else); a call names a status or an exception TYPE, never a message or text.
_log = StructuredLogger("r1")

# ``transcript_turns.turn_started_at_ms`` accepts 0 < ms < this (migration 0026's CHECK).
TURN_ANCHOR_LIMIT_MS = 4_102_444_800_000
# ``ai_voice`` and ``ai_played_ms`` accept these (migration 0136's CHECKs).  The voices are
# ``r1_tts.INTERVIEWER`` and ``r1_tts.LEARNER``; a line longer than a day is no line.
AI_VOICES = frozenset({"interviewer", "learner"})
AI_PLAYED_LIMIT_MS = 86_400_000


@dataclass(frozen=True)
class TerminalDisposition:
    """An internal R1 outcome mapped to an existing session lifecycle terminal reason.

    The CAS source status is deliberately NOT part of the disposition: it is a
    property of the session (waiting until ``activate_session`` succeeds,
    in_progress afterwards), never of the outcome.  ``R1TurnWriter.terminal``
    derives it from the caller's activation state.
    """

    terminal_reason: str
    completed: bool = False


# Existing accepted reasons: app/api/src/lib/session-lifecycle.ts:60-93 and
# screening_v2.call_sessions.chk_call_sessions_terminal_reason (0006, widened
# by the merged residency migration).  R1 intentionally adds no shared reason.
OUTCOME_DISPOSITIONS: dict[str, TerminalDisposition] = {
    "complete": TerminalDisposition("conversation_complete", completed=True),
    "candidate_left": TerminalDisposition("worker_crash"),
    "no_show": TerminalDisposition("worker_crash"),
    "provider_error": TerminalDisposition("provider_error"),
    "residency_timeout": TerminalDisposition("residency_timeout"),
    "shutdown_forced": TerminalDisposition("shutdown_forced"),
    "configuration_failed": TerminalDisposition("room_create_error"),
    "context_failed": TerminalDisposition("worker_crash"),
    # Meet, microphone and camera required (r1_meet_media): the interviewer ended it because the
    # candidate's camera or microphone stayed off.  The session ends as a candidate_left one does (no
    # shared reason is added); the attempt outcome (0159) carries the truth.
    "media_off": TerminalDisposition("worker_crash"),
    # R1_LEXY_FACE_END_SECONDS (default 0: never): the face stayed out of view for that long.  Not to
    # be switched on before the API and the attempt-outcome check accept ``face_off``.
    "face_off": TerminalDisposition("worker_crash"),
}


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _timing_columns(
    speaker: str,
    started_at_ms: int | None,
    ended_at_ms: int | None,
    voice: str | None,
    played_ms: int | None,
) -> dict[str, Any]:
    """The 0136 columns this turn can carry: only values their CHECKs accept, the rest left out.

    An end before the turn's own start, and an AI fact on a candidate row, are never written.
    """
    columns: dict[str, Any] = {}
    if (
        _is_int(ended_at_ms)
        and 0 < ended_at_ms < TURN_ANCHOR_LIMIT_MS
        and not (_is_int(started_at_ms) and ended_at_ms < started_at_ms)
    ):
        columns["turn_ended_at_ms"] = ended_at_ms
    if speaker == "bot":
        if isinstance(voice, str) and voice in AI_VOICES:
            columns["ai_voice"] = voice
        if _is_int(played_ms) and 0 <= played_ms <= AI_PLAYED_LIMIT_MS:
            columns["ai_played_ms"] = played_ms
    return columns


def _http_status(error: BaseException) -> int | None:
    """Extract only a numeric HTTP status for fail-soft logging; never log response content."""
    status = getattr(error, "code", getattr(error, "status", None))
    return status if isinstance(status, int) else None


class R1TurnWriter:
    """Write R1-only transcript fields and settle outcomes through isolated API seams."""

    def __init__(
        self,
        session_id: str | None,
        room: str,
        *,
        attempt_id: str | None = None,
        requester: Callable[..., dict[str, Any]] = _request_json,
    ) -> None:
        self.session_id = session_id
        self.room = room
        self.attempt_id = attempt_id
        self._requester = requester

    async def save_turn(
        self,
        turn_index: int,
        speaker: str,
        text: str,
        phase: str,
        *,
        interrupted: bool = False,
        started_at_ms: int | None = None,
        ended_at_ms: int | None = None,
        voice: str | None = None,
        played_ms: int | None = None,
    ) -> None:
        """Persist only non-empty R1 turns with the additive phase/interrupted fields.

        ``started_at_ms`` is the epoch-millisecond anchor of the turn on the worker's wall
        clock (``turn_started_at_ms``, migration 0026), written only when it lies in the
        column's CHECK window; it is what the recording player seeks by.  A turn with no
        anchor is written without the column, exactly as before.

        ``ended_at_ms``, ``voice`` and ``played_ms`` are migration 0136's timing facts: when the
        turn ended on the same clock, which voice spoke an AI line and how long it played.  They
        only describe the row, so they can never cost it: a write they make fail is logged by type
        and made again without them.
        """
        if not text.strip():
            return

        def write_turn() -> None:
            if not self.session_id:
                _log.warn("unknown_event", error_type="r1_transcript_skipped_no_session")
                return
            table = persistence._table("transcript_turns")
            if not table:
                raise persistence.LifecycleError("r1_persistence_disabled")
            row: dict[str, Any] = {
                "session_id": self.session_id,
                "turn_index": turn_index,
                "speaker": speaker,
                "text": text.strip(),
                "phase": phase,
                "interrupted": interrupted,
            }
            if (
                isinstance(started_at_ms, int)
                and not isinstance(started_at_ms, bool)
                and 0 < started_at_ms < TURN_ANCHOR_LIMIT_MS
            ):
                row["turn_started_at_ms"] = started_at_ms

            def insert(fields: dict[str, Any]) -> None:
                result = table.insert(fields).execute()
                if getattr(result, "error", None):
                    raise persistence.LifecycleError("r1_turn_write_failed")

            timing = _timing_columns(speaker, started_at_ms, ended_at_ms, voice, played_ms)
            if not timing:
                insert(row)
                return
            try:
                insert({**row, **timing})
            except Exception as exc:  # noqa: BLE001 - the transcript row is what gets scored
                _log.warn(
                    "unknown_event",
                    error_type="r1_turn_timing_dropped",
                    error_category=type(exc).__name__,
                    turn_index=turn_index,
                )
                insert(row)

        await asyncio.to_thread(write_turn)

    async def usage_disconnect(self, seconds: float, *, participant_kind: str = "agent") -> None:
        """Write the R1 usage-ledger disconnect before terminal settlement."""
        if not self.session_id:
            _log.warn("unknown_event", error_type="r1_usage_skipped_no_session")
            return
        payload = {
            "room": self.room,
            "participant_kind": participant_kind,
            "event": "disconnect",
            "seconds": max(0, seconds),
            "event_key": f"r1-disconnect:{self.session_id}",
            "occurred_at": datetime.now(timezone.utc).isoformat(),
        }
        await asyncio.to_thread(self._requester, "/api/internal/r1/usage", payload, 10.0)

    async def admin_log(
        self,
        event_type: str,
        *,
        turn_index: int | None = None,
        family_id: str | None = None,
        payload: dict[str, Any] | None = None,
        require_ack: bool = False,
    ) -> None:
        """Post one trusted administration row to the existing ``/api/internal/r1/admin-log``.

        The route validates ``event_type`` against ``r1_admin_log``'s CHECK set and stores
        ``payload`` as JSON, so the fidelity record (persona and content pins, moves delivered
        with their transcript turn, guard trips) needs no new column.  Rows hold turn indices,
        labels and counts, never an utterance.  The caller bounds and isolates failures: a
        failed row is logged by type and never stops the interview or its terminal write.
        The staged startup marker opts into ``require_ack``: no session or a
        non-acknowledging response is then a configuration failure before opening.
        """
        if not self.session_id:
            if require_ack:
                raise R1ContextError("r1_mode_marker_no_session")
            _log.warn("unknown_event", error_type="r1_admin_log_skipped_no_session")
            return
        body: dict[str, Any] = {
            "room": self.room,
            "event_type": event_type,
            "payload": payload or {},
        }
        if turn_index is not None:
            body["turn_index"] = turn_index
        if family_id:
            body["family_id"] = family_id
        result = await asyncio.to_thread(self._requester, "/api/internal/r1/admin-log", body, 10.0)
        if require_ack and (not isinstance(result, dict) or result.get("ok") is not True):
            raise R1ContextError("r1_mode_marker_unacknowledged")

    async def activate(self) -> Any:
        """CAS ``waiting`` to ``in_progress``; the caller must fail closed unless ``.ok``.

        Only the worker activates a session, and ``complete_session`` and the default
        ``fail_session`` compare-and-set from ``in_progress`` (plan section 4 step 8).
        Missing session ids are reported as a non-ok DISABLED outcome by ``persistence``.
        """
        return await persistence.activate_session(self.session_id)

    async def terminal(
        self, outcome: str, duration_sec: int, *, activated: bool | None = False
    ) -> Any:
        """Map an R1 outcome to a pre-existing terminal reason and the right CAS source.

        ``activated`` is the worker's own record of ``activate``: True leaves
        ``in_progress``, False (no-show, context or configuration failure, cancellation
        before the candidate joined) leaves ``waiting``.  None means the activation
        CAS timed out or errored, so it may still have landed from its thread: the
        failure CAS then tries ``in_progress`` first and ``waiting`` second (each is a
        compare-and-set, so only the real current status can match).  A CAS that does
        not apply is logged, never silent: a CONFLICT means another writer already
        settled the row, which an operator must be able to see.
        """
        if not self.session_id:
            _log.warn("unknown_event", error_type="r1_terminal_skipped_no_session")
            return None
        disposition = OUTCOME_DISPOSITIONS[outcome]
        if disposition.completed:
            result = await persistence.complete_session(
                self.session_id,
                duration_sec,
                disposition.terminal_reason,
            )
            self._log_unapplied(outcome, "in_progress", result)
            return result
        sources = ("in_progress", "waiting") if activated is None else (
            ("in_progress",) if activated else ("waiting",)
        )
        result = None
        for expected_status in sources:
            result = await persistence.fail_session(
                self.session_id,
                disposition.terminal_reason,
                expected_status=expected_status,
            )
            if getattr(result, "ok", False):
                return result
            self._log_unapplied(outcome, expected_status, result)
        return result

    @staticmethod
    def _log_unapplied(outcome: str, expected_status: str, result: Any) -> None:
        """Record a terminal CAS that did not apply (outcome and source are fixed labels)."""
        if getattr(result, "ok", False):
            return
        _log.warn(
            "unknown_event",
            error_type=f"r1_terminal_not_applied:{outcome}",
            error_category=f"{expected_status}_{getattr(result, 'kind', 'unknown')}",
        )

    async def attempt_outcome(self, outcome: str) -> None:
        """Best-effort PR-3 outcome write, intentionally after the durable terminal transition."""
        if not self.attempt_id:
            _log.info("unknown_event", error_type="r1_attempt_outcome_skipped_no_attempt")
            return
        payload = {"attempt_id": self.attempt_id, "outcome": outcome}
        try:
            await asyncio.to_thread(
                self._requester,
                "/api/internal/r1/attempt-outcome",
                payload,
                10.0,
            )
        except HTTPError as exc:
            if exc.code == 404:
                _log.info(
                    "unknown_event", error_type="r1_attempt_outcome_unavailable", status=404
                )
                exc.close()
                return
            _log.warn(
                "unknown_event",
                error_type="r1_attempt_outcome_failed",
                status=exc.code if isinstance(exc.code, int) else None,
            )
            exc.close()
        except Exception as exc:  # noqa: BLE001
            _log.warn(
                "unknown_event",
                error_type="r1_attempt_outcome_failed",
                error_category=type(exc).__name__,
                status=_http_status(exc),
            )
