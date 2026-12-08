"""Strict in-memory phone worker API for the M036 simulator. Test-only.

Models the server-side state machine the worker relies on: identity (attempt,
session, epoch, leg), consent before any assessment write, ordered CAS on the
question cursor with the real refusal statuses (``key_not_current``,
``stale_cursor``, ``plan_complete``), source-event idempotency, terminal states
that refuse later writes, and an in-memory callback store. Nothing here can
reach a network, database, dialer or ATS.

Every refusal is returned the way the server would return it AND recorded as a
named violation, so a worker bug is visible instead of crashing the harness.
"""
from __future__ import annotations

import asyncio
import contextvars
import copy
import functools
from typing import Any, Callable

#: The dispatch leg whose session issued the current API call (set by
#: ``LegClient``); unset means "the newest leg" (direct unit-test calls).
_WRITER_LEG: contextvars.ContextVar = contextvars.ContextVar("m036_writer_leg", default=None)
#: State-changing writes. A late one from an OLD leg, applied after a newer
#: leg began, can corrupt the newer leg's cursor or terminal state.
STATE_WRITE_OPS = frozenset({
    "commit_boundary", "record_probe", "complete_assessment", "consent_and_start_assessment",
    "start_assessment", "propose_callback", "confirm_callback", "commit_gate_turns",
})
#: Every call that writes anything (items are append-only transcript evidence).
WRITE_OPS = STATE_WRITE_OPS | frozenset({"post_event", "commit_item_turn", "heartbeat_attempt",
                                         "post_observability", "attempt_answered"})

#: Terminal worker events: after one of these the server refuses writes.
TERMINAL_EVENTS = frozenset({
    "candidate.opt_out", "candidate.wrong_number", "candidate.deferred_pre_disclosure",
    "disclosure.refused", "assessment.aborted", "consent.failed", "classify.machine",
    "call.unanswered", "call.rejected",
})
#: Events that must not follow a terminal one (all writes except leg/observability).
_POST_TERMINAL_OK = frozenset({"sip.participant_left", "assessment.completed"})


class StrictPhoneApi:
    """One session's durable server state, shared across reconnect legs."""

    def __init__(self, phone_mod: Any, *, attempt_id: str, session_id: str, plan: dict,
                 context: dict | None = None, ack_delay: float = 0.0,
                 fail: dict | None = None, callback_oracle: dict | None = None) -> None:
        self.phone = phone_mod
        self.attempt_id, self.session_id = attempt_id, session_id
        self.plan = copy.deepcopy(plan)
        self.keys = [q["key"] for q in plan["questions"]]
        self.context = dict(context or {})
        self.epoch = 0
        self.leg = 0
        self.cursor = 0
        self.completed_keys: list[str] = []
        self.consented = False
        self.started = False
        self.completed = False
        self.terminal: str | None = None
        self.answered = False
        self.ack_delay = ack_delay
        self.fail = dict(fail or {})
        self.callback_oracle = dict(callback_oracle or {})
        self.events: list[dict] = []
        self.boundaries: list[dict] = []
        self.items: list[dict] = []
        self.gate_turns: list[dict] = []
        self.probes: list[dict] = []
        self.proposals: dict[str, str] = {}
        self.bookings: list[dict] = []
        self.observability: list[dict] = []
        self.violations: list[dict] = []
        self.calls: list[str] = []
        self._seen: dict[str, dict] = {}
        #: Writes issued by an OLD leg after a newer leg began, with whether
        #: the server applied them (filled by ``LegClient``).
        self.old_leg_writes: list[dict] = []
        #: Harness clock (seconds since call start); stamps events/boundaries
        #: so audits can order them against the spoken trace.
        self.clock: Callable[[], float] | None = None

    def _now(self) -> float | None:
        return self.clock() if self.clock is not None else None

    def _writer(self) -> int:
        leg = _WRITER_LEG.get()
        return self.leg if leg is None else leg

    def for_leg(self, leg: int) -> "LegClient":
        return LegClient(self, leg)

    # ── identity ─────────────────────────────────────────────────────
    def begin_leg(self, epoch: int) -> None:
        """A new dispatch of the SAME session (reconnect): epoch must rise."""
        if type(epoch) is not int or epoch <= self.epoch:
            self._violation("invalid_reconnect_epoch")
            raise ValueError("reconnect epoch must increase")
        self.epoch = epoch
        self.leg += 1

    def _violation(self, code: str, **detail: Any) -> None:
        writer = self._writer()
        row = {"code": code, "leg": writer, **detail}
        if writer < self.leg:
            # Issued by a superseded leg: the refusal itself is the designed
            # protection, so the audit can tell it from a current-leg bug.
            row["old_leg"] = True
        self.violations.append(row)

    def _identity(self, *, attempt_id=None, session_id=None, epoch=None) -> str | None:
        if attempt_id is not None and str(attempt_id) != self.attempt_id:
            return "attempt_mismatch"
        if session_id is not None and str(session_id) != self.session_id:
            return "session_mismatch"
        if epoch is not None and (type(epoch) is not int or epoch != self.epoch):
            return "stale_epoch"
        return None

    async def _ack(self) -> None:
        if self.ack_delay:
            await asyncio.sleep(self.ack_delay)

    def _outcome(self, ok: bool, status: str | None, **fields: Any):
        outcome = self.phone.PhoneApiOutcome(ok, status, duplicate=bool(fields.pop("duplicate", False)))
        for name, value in fields.items():
            setattr(outcome, name, value)
        return outcome

    def _state(self):
        payload = {
            "ok": True, "status": "ok",
            "context": {"session_id": self.session_id, "status": "active", **self.context},
            "plan": copy.deepcopy(self.plan),
            "progress": {"cursor": self.cursor,
                         "next_key": self.keys[self.cursor] if self.cursor < len(self.keys) else None,
                         "completed_keys": list(self.completed_keys),
                         "plan_complete": self.cursor >= len(self.keys)},
            "turns": [{"turn_index": i, "speaker": t["speaker"], "text": t["text"]}
                      for i, t in enumerate(self.items) if not t["is_gate"]],
            "assessment_exists": self.started, "already_scored": self.completed,
            "gate_recorded": self.consented,
        }
        return self.phone.PhoneAssessmentState.parse(payload)

    # ── lifecycle ────────────────────────────────────────────────────
    async def attempt_answered(self, attempt_id):
        self.calls.append("attempt_answered")
        self.answered = True
        return self.phone.PhoneAnswerProbe(True, answered=True)

    async def heartbeat_attempt(self, attempt_id, session_id, *, epoch):
        self.calls.append("heartbeat")
        problem = self._identity(attempt_id=attempt_id, session_id=session_id, epoch=epoch)
        if problem:
            self._violation(problem, op="heartbeat")
            return self._outcome(True, "lease_lost")
        outcome = self._outcome(True, self.phone.HEARTBEAT_OK_STATUS)
        outcome.next_heartbeat_seconds = self.phone.HEARTBEAT_FALLBACK_SEC
        return outcome

    async def post_event(self, attempt_id, event_type, *, epoch=None, session_id=None,
                         recording_discarded=False, notice_version=None):
        self.calls.append("post_event")
        await self._ack()
        row = {"event": event_type, "epoch": epoch, "leg": self._writer(),
               "recording_discarded": bool(recording_discarded), "at": self._now()}
        if notice_version is not None:  # addendum 1 W2.3: the consent wording heard
            row["notice_version"] = notice_version
        self.events.append(row)
        if event_type not in self.phone.PHONE_WORKER_EVENTS:
            self._violation("event_not_allowed", event=event_type)
            return self._outcome(False, "invalid_request")
        problem = self._identity(attempt_id=attempt_id, session_id=session_id, epoch=epoch)
        if problem:
            self._violation(problem, op="post_event", event=event_type)
            return self._outcome(True, "ignored", ignored_reason="stale_epoch")
        if self.terminal and event_type not in _POST_TERMINAL_OK:
            self._violation("event_after_terminal", event=event_type, terminal=self.terminal)
            return self._outcome(True, "ignored", ignored_reason="terminal")
        if event_type == "disclosure.delivered":
            self.consented = True
        if event_type in TERMINAL_EVENTS:
            self.terminal = event_type
        row["applied"] = True
        return self._outcome(True, "applied")

    async def consent_and_start_assessment(self, attempt_id, session_id, epoch):
        self.calls.append("consent_and_start")
        await self._ack()
        problem = self._identity(attempt_id=attempt_id, session_id=session_id, epoch=epoch)
        if problem or self.terminal:
            self._violation(problem or "consent_after_terminal", op="consent_and_start")
            return self.phone.PhoneAssessmentState(False, "consent_start_failed")
        self.events.append({"event": "disclosure.delivered", "epoch": epoch, "leg": self._writer(),
                            "via": "consent_and_start", "applied": True, "at": self._now()})
        self.consented = True
        self.started = True
        return self._state()

    async def start_assessment(self, attempt_id, session_id):
        self.calls.append("start_assessment")
        await self._ack()
        problem = self._identity(attempt_id=attempt_id, session_id=session_id)
        if problem:
            self._violation(problem, op="start_assessment")
            return self.phone.PhoneAssessmentState(False, "session_binding_mismatch")
        if self.terminal:
            self._violation("start_after_terminal", terminal=self.terminal)
            return self.phone.PhoneAssessmentState(False, "engagement_terminal")
        if not self.consented:
            self._violation("assessment_before_consent")
            return self.phone.PhoneAssessmentState(False, "disclosure_not_delivered")
        if self.completed:
            return self.phone.PhoneAssessmentState(False, "already_scored")
        self.started = True
        return self._state()

    async def fetch_assessment_state(self, session_id):
        self.calls.append("fetch_state")
        if self._identity(session_id=session_id):
            return self.phone.PhoneAssessmentState(False, "unknown_session")
        if not self.started and not self.consented:
            return self.phone.PhoneAssessmentState(False, "plan_missing")
        return self._state()

    # ── assessment writes ────────────────────────────────────────────
    def _writable(self, op: str) -> str | None:
        if self.terminal:
            self._violation("write_after_terminal", op=op, terminal=self.terminal)
            return "session_not_active"
        if not (self.consented and self.started):
            self._violation("write_before_consent", op=op)
            return "session_not_active"
        return None

    async def record_probe(self, session_id, question_key, expected_index, source_event_id):
        self.calls.append("record_probe")
        await self._ack()
        if self._identity(session_id=session_id):
            return self._outcome(False, "unknown_session")
        refused = self._writable("record_probe")
        if refused:
            return self._outcome(False, refused)
        if expected_index != self.cursor or question_key != (self.keys[self.cursor] if self.cursor < len(self.keys) else None):
            self._violation("probe_wrong_key", key=question_key, cursor=self.cursor)
            return self._outcome(False, "key_not_current")
        if any(p["source_event_id"] == source_event_id for p in self.probes):
            return self._outcome(True, "duplicate", duplicate=True)
        self.probes.append({"key": question_key, "source_event_id": source_event_id, "leg": self._writer()})
        return self._outcome(True, "probe_recorded")

    async def commit_boundary(self, session_id, question_key, expected_index, source_event_id, turns,
                              covered_question_keys=None, disposition=None):
        self.calls.append("commit_boundary")
        await self._ack()
        if self._identity(session_id=session_id):
            self._violation("session_mismatch", op="commit_boundary")
            return self._outcome(False, "unknown_session")
        refused = self._writable("commit_boundary")
        if refused:
            return self._outcome(False, refused)
        covered = list(covered_question_keys or [])
        row = {"question_key": question_key, "expected_index": expected_index,
               "source_event_id": source_event_id, "turns": copy.deepcopy(list(turns)),
               "covered_question_keys": covered, "disposition": disposition, "leg": self._writer()}
        if source_event_id in self._seen:
            previous = self._seen[source_event_id]
            if ({k: v for k, v in previous.items() if k not in {"leg", "at"}}
                    != {k: v for k, v in row.items() if k != "leg"}):
                self._violation("conflicting_duplicate_cas", key=question_key)
                return self._outcome(False, "stale_cursor", cursor=self.cursor)
            return self._outcome(True, "applied", duplicate=True, cursor=self.cursor,
                                 plan_complete=self.cursor >= len(self.keys))
        if self.fail.get("cas_unavailable"):
            self.fail["cas_unavailable"] -= 1
            return self._outcome(False, "phone_assessment_error")
        if self.cursor >= len(self.keys):
            self._violation("commit_after_plan_complete", key=question_key)
            return self._outcome(False, "plan_complete", plan_complete=True, cursor=self.cursor)
        if expected_index != self.cursor:
            self._violation("stale_cursor", key=question_key, expected=expected_index, cursor=self.cursor)
            return self._outcome(False, "stale_cursor", cursor=self.cursor)
        if question_key != self.keys[self.cursor]:
            self._violation("key_not_current", key=question_key, cursor=self.cursor)
            return self._outcome(False, "key_not_current", cursor=self.cursor, expected_key=self.keys[self.cursor])
        expected_cover = self.keys[self.cursor + 1:self.cursor + 1 + len(covered)]
        if covered != expected_cover:
            self._violation("invalid_coverage", key=question_key)
            return self._outcome(False, "invalid_coverage", cursor=self.cursor)
        row["at"] = self._now()
        self._seen[source_event_id] = row
        self.boundaries.append(row)
        self.cursor += 1 + len(covered)
        self.completed_keys.extend([question_key, *covered])
        return self._outcome(True, "applied", cursor=self.cursor, plan_complete=self.cursor >= len(self.keys))

    async def commit_item_turn(self, session_id, speaker, text, source_item_id, turn_started_at_ms=None,
                               *, is_gate=False):
        self.calls.append("commit_item_turn")
        await self._ack()
        if self._identity(session_id=session_id):
            self._violation("session_mismatch", op="commit_item_turn")
            return self._outcome(False, "unknown_session")
        if not is_gate:
            refused = self._writable("commit_item_turn")
            if refused:
                return self._outcome(False, refused)
        for existing in self.items:
            if existing["source_item_id"] == source_item_id:
                if existing["text"] != text or existing["speaker"] != speaker:
                    self._violation("conflicting_duplicate_item")
                return self._outcome(True, "applied", duplicate=True)
        self.items.append({"speaker": speaker, "text": text, "source_item_id": source_item_id,
                           "turn_started_at_ms": turn_started_at_ms, "is_gate": bool(is_gate),
                           "leg": self._writer(), "cursor_at_write": self.cursor,
                           "key_at_write": self.keys[self.cursor] if self.cursor < len(self.keys) else None})
        return self._outcome(True, "applied", duplicate=False)

    async def commit_gate_turns(self, session_id, turns, source_event_id):
        self.calls.append("commit_gate_turns")
        await self._ack()
        problem = self._identity(session_id=session_id)
        if problem:
            self._violation(problem, op="commit_gate_turns")
            return self._outcome(False, "invalid_request")
        if self.gate_turns:
            return self._outcome(True, "already_recorded", duplicate=True)
        self.gate_turns = copy.deepcopy(list(turns))
        return self._outcome(True, "ok")

    async def complete_assessment(self, attempt_id, session_id, metrics=None):
        self.calls.append("complete_assessment")
        await self._ack()
        problem = self._identity(attempt_id=attempt_id, session_id=session_id)
        if problem:
            self._violation(problem, op="complete_assessment")
            return self._outcome(False, "unknown_session")
        if self.terminal and self.terminal != "assessment.completed":
            self._violation("complete_after_terminal", terminal=self.terminal)
            return self._outcome(False, "session_not_active")
        if self.cursor < len(self.keys):
            self._violation("complete_before_plan_exhausted", cursor=self.cursor)
            return self._outcome(False, "plan_incomplete")
        self.completed = True
        return self._outcome(True, self.phone.ASSESSMENT_SCORED_STATUS)

    async def post_observability(self, session_id, metrics):
        self.calls.append("post_observability")
        self.observability.append({"leg": self._writer(), "keys": sorted(metrics) if isinstance(metrics, dict) else None})
        return self._outcome(True, "applied")

    # ── callbacks (in-memory store; no dialer) ───────────────────────
    async def propose_callback(self, attempt_id, starts_at):
        self.calls.append("propose_callback")
        await self._ack()
        if self._identity(attempt_id=attempt_id):
            self._violation("attempt_mismatch", op="propose_callback")
            return self._outcome(False, "unknown_attempt"), None
        status = self.callback_oracle.get(starts_at, self.callback_oracle.get("*", "window_closed"))
        if status != "proposal_valid":
            return self._outcome(False, status), None
        self.proposals[starts_at] = "proposed"
        proposal = self.phone.CallbackProposal({
            "starts_at": starts_at, "ends_at": starts_at, "weekday": "Monday",
            "ist_date": str(starts_at)[:10], "ist_time": str(starts_at)[11:16] or "15:00",
            "time_zone": "Asia/Kolkata"})
        return self._outcome(True, "proposal_valid"), proposal

    async def confirm_callback(self, attempt_id, starts_at):
        self.calls.append("confirm_callback")
        await self._ack()
        if self._identity(attempt_id=attempt_id):
            self._violation("attempt_mismatch", op="confirm_callback")
            return self._outcome(False, "unknown_attempt")
        if self.proposals.get(starts_at) != "proposed":
            self._violation("confirm_without_proposal")
            return self._outcome(False, "proposal_missing")
        if self.fail.get("booking_failure"):
            return self._outcome(False, "window_closed")
        self.proposals[starts_at] = "confirmed"
        self.bookings.append({"starts_at": starts_at, "leg": self._writer()})
        return self._outcome(True, "ok")

    async def book_appointment(self, attempt_id, starts_at, duration_seconds):
        self.calls.append("book_appointment")
        self._violation("legacy_booking_path")
        return self._outcome(False, "attempt_in_flight")

    async def aclose(self):
        return None

    def __getattr__(self, name: str):
        if name.startswith("_"):
            raise AttributeError(name)
        # An endpoint this fake does not model is a harness gap: record it
        # loudly and make the call fail closed, never succeed silently.
        self.__dict__.setdefault("violations", []).append({"code": "unmodelled_endpoint", "name": name})
        raise AttributeError(name)

    def ledger(self) -> dict:
        return {"cursor": self.cursor, "question_count": len(self.keys), "consented": self.consented,
                "started": self.started, "completed": self.completed, "terminal": self.terminal,
                "epoch": self.epoch, "legs": self.leg, "boundaries": copy.deepcopy(self.boundaries),
                "items": copy.deepcopy(self.items), "events": copy.deepcopy(self.events),
                "probes": copy.deepcopy(self.probes), "bookings": copy.deepcopy(self.bookings),
                "violations": copy.deepcopy(self.violations), "gate_turn_count": len(self.gate_turns),
                "old_leg_writes": copy.deepcopy(self.old_leg_writes)}


def _applied(outcome: Any) -> bool:
    """Did the server apply this write (not refused, ignored or a duplicate)?"""
    if isinstance(outcome, tuple):
        outcome = outcome[0]
    if not getattr(outcome, "ok", False) or getattr(outcome, "duplicate", False):
        return False
    return getattr(outcome, "status", None) not in {"ignored", "lease_lost", "duplicate", "already_recorded"}


class LegClient:
    """The API as ONE dispatch leg's session sees it.

    Every call is attributed to ``leg`` (so a late write from a superseded leg
    is visible as such), and an optional ``hold`` delays this leg's calls until
    released: the scenario bank uses it to land real production callbacks of
    the old session task AFTER the new leg began.
    """

    def __init__(self, api: StrictPhoneApi, leg: int) -> None:
        self._api = api
        self._leg = leg
        self.hold: asyncio.Event | None = None
        self.held_calls = 0

    def __getattr__(self, name: str):
        if name.startswith("_"):
            raise AttributeError(name)
        target = getattr(self._api, name)
        if not asyncio.iscoroutinefunction(target):
            return target
        api, leg, client = self._api, self._leg, self

        # functools.wraps keeps the real signature visible: the production
        # worker sends `disposition` only when inspect.signature() of
        # commit_boundary lists it (agent.py), so a bare (*args, **kwargs)
        # wrapper silently dropped every simulated disposition.
        @functools.wraps(target)
        async def call(*args, **kwargs):
            if client.hold is not None and not client.hold.is_set() and name != "aclose":
                client.held_calls += 1
                await client.hold.wait()
            token = _WRITER_LEG.set(leg)
            try:
                outcome = await target(*args, **kwargs)
            finally:
                _WRITER_LEG.reset(token)
            if name in WRITE_OPS and leg < api.leg:
                api.old_leg_writes.append({"op": name, "writer_leg": leg, "current_leg": api.leg,
                                           "applied": _applied(outcome),
                                           "state_write": name in STATE_WRITE_OPS, "at": api._now()})
            return outcome
        return call
