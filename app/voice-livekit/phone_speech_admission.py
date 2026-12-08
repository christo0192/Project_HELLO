"""M036 S21: speech admission and the one output lease (PHONE_SPEECH_ADMISSION).

Behind ``PHONE_SPEECH_ADMISSION`` and the M036 master ``PHONE_M036_BUNDLE``
(both default OFF; master OFF always wins). The coordinator installs it only
when S02's recovery controller (``phone_recovery``) and S20's repair ledger are
both on, and hands it to that controller (``RecoveryController.admission``):
S02 stays the single authority for VAD activity, held input, unresolved
finals and the remaining deadline; this module only records which admitted
line holds the output and answers "may this line speak now?" synchronously.
When OFF it is never constructed and nothing here runs.

Everything logged is a fixed identifier or a number (allowlisted fields
``error_type``, ``error_category``, ``rejection_reason``, ``phase``,
``turn_index``, ``option_count`` and ``schema``). No text, names or
identifiers leave. Pure stdlib; the coordinator injects the clock and logger.
"""

from __future__ import annotations

import asyncio
import inspect
import itertools
import os
from dataclasses import dataclass
from typing import Any, Callable

import phone_m036_bundle
from phone_recovery import playout_stall_bound


# ── M036 S21 (PHONE_SPEECH_ADMISSION): one output lease, owned by S02 ───────
#
# S02's controller is the single authority for the call's non-reply output.
# Every routed ``session.say`` site asks ``admit`` (synchronous: no await, no
# task, no deadline of its own) immediately before it speaks, and binds the
# returned handle as THE output lease. The lease is held by that exact handle
# until it is done (or past the bundle's existing playout-stall bound, so a
# wedged line can never block the call). Legal and terminal lines are always
# admitted, whatever else holds the lease, with their text and timing
# untouched. Recovery re-says (S02, S14, S18) and the S16 re-say of a cut first
# question are never refused (a refusal there would be dead air): they wait
# for another admitted line only inside the episode's own quiet wait. The rest
# (silence ladder, S15 re-invite) take their existing "not now" path while
# another admitted line still plays. The coordinator's normal generated reply
# is not routed here (S04 already fences it by exact handle).
#
# One content-free trace line per candidate turn: question index, exchange id,
# input revision, floor owner, held input, the last proposed output and its
# admission decision, the output sequence and its delivery (sequence numbers,
# never wall-clock times or text).


def speech_admission_enabled() -> bool:
    """S21 is phone-only and dark unless both literal switches are ON. The
    coordinator also requires S02 (the recovery controller) and S20 (the
    repair ledger) at the point of use; with either off it is never built."""
    master_on = phone_m036_bundle.master_on()
    child_on = (os.getenv("PHONE_SPEECH_ADMISSION") or "").strip().lower() == "on"
    return master_on and child_on


ADMISSION_LOG_TYPE = "phone_m036_admission"
TRACE_LOG_TYPE = "phone_m036_turn_trace"

#: Output kinds. Legal and terminal lines are always admitted.
LEGAL, TERMINAL, DELIVERY, PRESENCE = "legal", "terminal", "delivery", "presence"
KINDS = frozenset({LEGAL, TERMINAL, DELIVERY, PRESENCE})
ALWAYS_ADMITTED = frozenset({LEGAL, TERMINAL})
#: Every routed site (fixed ids, logged as ``phase``).
FAMILIES = frozenset({
    "s02_fallback", "s14_tail", "s18_yield", "s16_respeak", "s15_reinvite",
    "silence_prompt", "silence_nudge", "silence_goodbye", "qna_nudge",
    "revocation_confirm", "deterministic_close", "teardown_close",
})
#: Recovery re-says and the S16 re-say: never refused (design D5, review A5).
NEVER_REFUSED = frozenset({"s02_fallback", "s14_tail", "s18_yield", "s16_respeak"})
#: Every admission decision reason (fixed set, logged as ``rejection_reason``).
#: M036 S24: the repair a turn took, named on its trace line (no output of
#: its own is routed here: the repair is the coordinator's generated reply).
REPAIR_REASONS = frozenset({
    "s24_correction", "s24_garble", "s24_bare_binary", "s24_question_back", "s24_late_statement",
})
#: M036 S26: the doubt-ask and hold turns, named on the same trace line.
S26_REPAIR_REASONS = frozenset({
    "s26_hold", "s26_parts", "s26_essential", "s26_partly", "s26_not_answered",
})
#: M036 S27: the auto-parts ask, named on the same trace line.
S27_REPAIR_REASONS = frozenset({"s27_auto_parts"})
REASONS = frozenset({
    "admitted", "legal", "admitted_over_busy", "lease_busy", "stale_epoch", "unlisted",
}) | REPAIR_REASONS | S26_REPAIR_REASONS | S27_REPAIR_REASONS

_EPOCHS = itertools.count(1)


def _handle_done(handle: Any) -> bool:
    """True unless the handle positively reports it is still playing. A
    handle with no ``done()`` (or a non-boolean answer) never holds the lease:
    unknown is not busy, so nothing is ever refused on a guess."""
    done = getattr(handle, "done", None)
    if not callable(done):
        return True
    try:
        return done() is not False
    except Exception:  # noqa: BLE001
        return True


@dataclass
class OutputLease:
    epoch: int
    seq: int
    kind: str
    family: str
    handle: Any
    bound_mono: float
    limit_sec: float


@dataclass(frozen=True)
class Admission:
    admitted: bool
    reason: str


class SpeechAdmission:
    """The S21 output lease and admission decisions for ONE call leg.

    Every method is synchronous (pinned by a source test): the admission
    never waits, sleeps or schedules anything. The only future it hands out
    (``playout_future``) is observed by an S02 episode's existing quiet wait."""

    def __init__(self, *, clock: Callable[[], float], log: Callable[..., None]) -> None:
        self._clock = clock
        self._log = log
        self.epoch = next(_EPOCHS)
        self.retired = False
        self.lease: OutputLease | None = None
        self._seq = 0
        self.counters: dict[str, int] = {}
        #: (family, admitted, reason) per decision, in order (tests, trace).
        self.decisions: list[tuple[str, bool, str]] = []
        self._turn: dict[str, Any] | None = None
        self._turn_seq = 0

    # ── bookkeeping ────────────────────────────────────────────────────────
    def count(self, name: str) -> None:
        self.counters[name] = self.counters.get(name, 0) + 1

    def _emit(self, category: str, *, level: str = "info", reason: str | None = None,
              family: str | None = None, count: int | None = None,
              log_type: str = ADMISSION_LOG_TYPE, **extra: Any) -> None:
        fields: dict[str, Any] = {"error_type": log_type, "error_category": category}
        if reason is not None:
            fields["rejection_reason"] = reason
        if family is not None:
            fields["phase"] = family
        if count is not None:
            fields["option_count"] = int(count)
        fields.update(extra)
        try:
            self._log(level, **fields)
        except Exception:  # noqa: BLE001 - logging never breaks the call
            pass

    # ── the lease ──────────────────────────────────────────────────────────
    def busy(self, exempt: Any = ()) -> OutputLease | None:
        """The lease while its exact handle still plays, else None. A lease
        past its playout-stall bound expires here (logged, never blocking)."""
        lease = self.lease
        if lease is None:
            return None
        if _handle_done(lease.handle):
            self.lease = None
            return None
        if id(lease.handle) in exempt:
            return None
        if self._clock() - lease.bound_mono >= lease.limit_sec:
            self.lease = None
            self.count("lease_expired")
            self._emit("lease_expired", level="warn", family=lease.family)
            return None
        return lease

    def holder(self, *, current: Any = None, exempt: Any = ()) -> OutputLease | None:
        """For an S02 episode: the admitted line it must wait for, or None.

        A legal / terminal line is always waited for (never cut). A non-legal
        line that is the episode's current handle is left to today's
        exact-handle cancel; an older one still playing is waited for."""
        lease = self.busy(exempt)
        if lease is None:
            return None
        if lease.kind not in ALWAYS_ADMITTED and current is not None and lease.handle is current:
            return None
        return lease

    def playout_future(self, lease: OutputLease) -> Any:
        """A future that completes when the lease's line stops playing or its
        bound passes (never raises). None when nothing can be observed."""
        playout = getattr(lease.handle, "wait_for_playout", None)
        if not callable(playout):
            return None
        try:
            value = playout()
        except Exception:  # noqa: BLE001
            return None
        if not inspect.isawaitable(value):
            return None
        remaining = max(0.0, lease.bound_mono + lease.limit_sec - self._clock())
        return asyncio.ensure_future(self._observe(lease, value, remaining))

    async def _observe(self, lease: OutputLease, value: Any, remaining: float) -> None:
        try:
            await asyncio.wait_for(value, timeout=remaining)
        except asyncio.CancelledError:
            raise  # the episode stopped observing: the lease is NOT released
        except (Exception, asyncio.TimeoutError):  # noqa: BLE001
            pass
        self.release(lease.handle)

    def release(self, handle: Any) -> None:
        """Release by EXACT handle only; any other handle is a stale event."""
        lease = self.lease
        if lease is not None and lease.handle is handle:
            self.lease = None
        elif handle is not None:
            self.count("stale_event_rejected")

    # ── decisions ──────────────────────────────────────────────────────────
    def admit(self, kind: str, family: str, *, exempt: Any = ()) -> Admission:
        """Admit one proposed output NOW (synchronous). The caller speaks in
        the same synchronous run and then calls ``bind`` with the handle."""
        family = family if family in FAMILIES else "unlisted"
        if kind in ALWAYS_ADMITTED:
            decision = Admission(True, "legal")
        elif self.retired:
            decision = Admission(False, "stale_epoch")
        elif kind not in KINDS or family == "unlisted":
            decision = Admission(True, "unlisted")  # a programming error never silences
        elif self.busy(exempt) is not None:
            decision = (Admission(True, "admitted_over_busy") if family in NEVER_REFUSED
                        else Admission(False, "lease_busy"))
        else:
            decision = Admission(True, "admitted")
        self.decisions.append((family, decision.admitted, decision.reason))
        self.count(f"{'admitted' if decision.admitted else 'refused'}_{decision.reason}")
        self._emit("admitted" if decision.admitted else "refused",
                   level="warn" if decision.reason in {"admitted_over_busy", "unlisted"} else "info",
                   reason=decision.reason, family=family)
        self._note(family, decision, None)
        return decision

    def bind(self, handle: Any, kind: str, family: str, text: Any = None) -> OutputLease | None:
        """Bind the spoken handle as THE lease (one at a time: a newer
        admitted line replaces the older binding; the SDK queues speech, it
        never mixes it)."""
        if handle is None or self.retired:
            return None
        self._seq += 1
        lease = OutputLease(
            epoch=self.epoch, seq=self._seq, kind=kind if kind in KINDS else DELIVERY,
            family=family if family in FAMILIES else "unlisted", handle=handle,
            bound_mono=self._clock(), limit_sec=playout_stall_bound(text),
        )
        self.lease = lease
        if self._turn is not None:
            self._turn["lease"] = lease
        return lease

    # ── the per-turn trace ─────────────────────────────────────────────────
    def open_turn(self, *, question_index: Any, exchange_id: Any, revision: Any,
                  candidate_speaking: bool, held_input: bool,
                  recovery_active: bool) -> None:
        """A candidate turn arrived: flush the previous turn's line, open one."""
        if self.retired:
            return
        self._flush()
        self._turn_seq += 1
        floor = ("c" if candidate_speaking else "r" if recovery_active
                 else "b" if self.busy() is not None else "n")
        self._turn = {
            "q": question_index if isinstance(question_index, int) else None,
            "a": exchange_id if isinstance(exchange_id, int) else None,
            "rev": revision if isinstance(revision, int) else 0,
            "f": floor, "h": 1 if held_input else 0,
            "family": None, "decision": "no_output", "reason": "none", "lease": None,
        }

    def note_repair(self, reason: str) -> None:
        """M036 S24: name this turn's missed-answer repair on its trace line
        (``rejection_reason``) unless a routed line already set the reason.
        Synchronous; never admits, binds or refuses anything."""
        if self.retired or reason not in (REPAIR_REASONS | S26_REPAIR_REASONS | S27_REPAIR_REASONS)                 or self._turn is None:
            return
        if self._turn.get("reason") == "none":
            self._turn["reason"] = reason

    def _note(self, family: str, decision: Admission, lease: OutputLease | None) -> None:
        if self._turn is None:
            # Output before any candidate turn (pre-loop lines): turn 0.
            self._turn = {"q": None, "a": None, "rev": 0, "f": "n", "h": 0,
                          "family": None, "decision": "no_output", "reason": "none",
                          "lease": None}
        self._turn.update(
            family=family, reason=decision.reason,
            decision=("legal" if decision.reason == "legal"
                      else "admitted" if decision.admitted else "refused"),
        )

    def _flush(self) -> None:
        turn = self._turn
        self._turn = None
        if turn is None:
            return
        lease = turn["lease"]
        if lease is None:
            delivery = "n"
        elif bool(getattr(lease.handle, "interrupted", False)):
            delivery = "i"
        elif _handle_done(lease.handle) and callable(getattr(lease.handle, "done", None)):
            delivery = "p"
        else:
            delivery = "u"
        q = "x" if turn["q"] is None else str(turn["q"])
        a = "x" if turn["a"] is None else str(turn["a"])
        o = "x" if lease is None else str(lease.seq)
        schema = f"q{q}.a{a}.f{turn['f']}.h{turn['h']}.o{o}.d{delivery}"[:64]
        self._emit(turn["decision"], reason=turn["reason"], family=turn["family"] or "none",
                   log_type=TRACE_LOG_TYPE, turn_index=self._turn_seq,
                   option_count=max(0, int(turn["rev"])), schema=schema)

    def retire(self) -> None:
        """The leg ended: flush the trace, drop the lease; later proposals
        from this leg are refused (legal lines excepted)."""
        if self.retired:
            return
        self._flush()
        self.retired = True
        self.lease = None
