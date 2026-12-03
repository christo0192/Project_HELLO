"""M036 S20: one shared repair ledger (PHONE_REPAIR_BUDGET).

Behind ``PHONE_REPAIR_BUDGET`` and the M036 master ``PHONE_M036_BUNDLE`` (both
default OFF; master OFF always wins). OFF, the coordinator never builds a
ledger and every re-ask site runs its inherited counter code unchanged.

ON, every mechanism that can author a bot-initiated re-ask, repair, repeat or
presence line asks this ledger at its EXISTING decision point. The ledger is
pure and synchronous: it never waits, never schedules anything and never
speaks. It answers admit / refuse with a named reason, and it is the only
writer of the coordinator's per-key re-ask counters while it is installed:

* ``answer``    a delivered question whose answer is missing or unusable
                (inherited answer gate, its coalesced form, S07 essential
                repair, S13 follow-up). Per key: the inherited answer cap and
                the combined per-key ceiling, with the LAST combined slot
                kept for delivery (review R2). Per call: three, logged only
                (``answer_call_would_refuse``), never enforced on the
                inherited gate in v1 (review R3); S07 / S13 keep their own
                per-call allowance (the probe ledger). The S01 heard-cut
                re-ask is answer-kind for the trace but keeps today's rule
                exactly (``interrupted < 1`` and combined ``< 3``, no
                reserved slot: finalizer M2).
* ``delivery``  the question was never heard (inherited interrupted re-ask,
                delivery-gate drift, S01 unheard asks, the overlap router,
                S13's cut follow-up). Exactly today's sub-caps and today's
                combined ceiling of three (review R1/R2): the answer budget
                can never take the last slot from them.
* ``requested`` the candidate asked ("sorry?", "come again", "hello?"): S06.
                Today's accounting exactly (finalizer M1/M3): a counted
                request debits the answer counter under the answer cap and the
                combined per-key ceiling of three, one count per logical
                exchange, and there is NO per-call bound. The risk plan keeps
                the combined ceiling of three and gives requests "their
                existing separate reasons and limits"; a separate request pool
                that could exceed that ceiling needs the owner's sign-off.
* ``recovery`` / ``presence_bot`` re-says after a stalled, cut or yielded
                line (S02, S14, S18, S15, S16, the S01 unsettled ask, the
                capped overlap ask) and the silence ladder. Recorded for the
                trace only; NEVER refused and never counted against a refusal
                predicate (review D5/R1), because refusing them makes dead air.

Legal and protected lines (consent, recording, disclosure, opt-out,
withdrawal, appeal, identity / conflict, callback, closing) are not routed
here at all, so they can never be budget-refused.

Coalescing (review R5): a second admit in the SAME logical exchange, for the
same key and the same family, is admitted again as ``coalesced`` (the same
repair is re-authored) and spends nothing. The probe-ledger families
(S07, S13) never coalesce here: their reservation is always made.

Boundaries the turn hook populates carry one immutable verdict
(``advance`` or ``hold``). The background commit consumes it instead of
re-deriving the decision from counters that may have moved (review R4).

Everything logged is a fixed identifier or a count on the logger allowlist
(``error_type``, ``error_category``, ``rejection_reason``, ``phase``,
``turn_index``, ``option_count``). No text leaves.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any, Callable, MutableMapping, MutableSet

import phone_m036_bundle


def repair_budget_enabled() -> bool:
    """Phone-only and dark unless both literal switches are ON."""
    master_on = phone_m036_bundle.master_on()
    child_on = (os.getenv("PHONE_REPAIR_BUDGET") or "").strip().lower() == "on"
    return master_on and child_on


ANSWER = "answer"
DELIVERY = "delivery"
REQUESTED = "requested"
RECOVERY = "recovery"
PRESENCE_BOT = "presence_bot"
KINDS = frozenset({ANSWER, DELIVERY, REQUESTED, RECOVERY, PRESENCE_BOT})

#: The coordinator's inherited per-key ceilings (agent.py ``combined_reask_cap``,
#: ``INTERRUPTED_REASK_CAP``, ``PHONE_CONTINUATION_ASK_CAP``, the drift cap).
#: The coordinator passes its own values in; these are the defaults it pins.
COMBINED_PER_KEY = 3
INTERRUPTED_PER_KEY = 1
CONTINUATION_PER_KEY = 2
DRIFT_PER_KEY = 2
#: Review R3: logged only on the inherited answer gate (never refuses in v1).
ANSWER_PER_CALL = 3

#: Boundary key of the immutable verdict the commit consumes.
BOUNDARY_KEY = "m036_repair_verdict"
LOG_TYPE = "phone_m036_repair_budget"

ADVANCE = "advance"
HOLD = "hold"


@dataclass(frozen=True)
class Family:
    name: str
    kind: str
    #: Coalescing group (same logical exchange + key + group = one spend).
    #: The family itself (review R5: only the same mechanism's own
    #: re-authoring coalesces); S13's cut re-ask shares the inherited
    #: interrupted re-ask's group because it is that branch's own sub-path.
    #: None: never coalesced here (S06 coalesces per exchange through
    #: ``repeat_counted_exchanges``, exactly as today).
    group: str | None
    #: Which inherited counter an admit writes (None: the ledger's own records).
    counter: str | None


_FAMILY_LIST = (
    # answer repairs
    Family("answer_gate", ANSWER, "answer_gate", "answer"),
    Family("answer_gate_coalesced", ANSWER, "answer_gate_coalesced", "answer"),
    Family("guard_heard", ANSWER, "guard_heard", "interrupted"),
    Family("s07_essential", ANSWER, None, "answer"),
    Family("s13_followup", ANSWER, None, "answer"),
    # M036 S24: one missed-answer repair per question, ever. A plan question
    # marked mandatory is passed with no action id (it never touches the
    # shared per-call probe pool); an optional one passes its action id and
    # is checked against / reserves that pool exactly like S07 / S13.
    Family("s24_missed", ANSWER, None, "answer"),
    # M036 S26: one targeted doubt-ask per question, ever; never the shared
    # per-call probe pool (bounded by one per question instead).
    Family("s26_doubt", ANSWER, None, "answer"),
    # delivery repairs (the question was never heard)
    Family("interrupted_inherited", DELIVERY, "interrupted_inherited", "interrupted"),
    Family("drift", DELIVERY, "drift", "drift"),
    Family("guard_unheard_continuation", DELIVERY, "guard_unheard_continuation", "continuation"),
    Family("guard_unheard_interrupted", DELIVERY, "guard_unheard_interrupted", "interrupted"),
    Family("router_continuation", DELIVERY, "router_continuation", "continuation"),
    Family("router_overlap", DELIVERY, "router_overlap", "interrupted"),
    # S13's cut follow-up IS the inherited interrupted re-ask's own branch
    # (same counter, same cap): one coalescing group (finalizer N4).
    Family("s13_interrupted", DELIVERY, "interrupted_inherited", "interrupted"),
    # candidate requests: today's S06 debit of the answer counter; coalesced
    # per logical exchange through ``repeat_counted_exchanges`` (as today).
    Family("s06_repeat", REQUESTED, None, "answer"),
    Family("s06_late_repeat", REQUESTED, None, "answer"),
    # record-only: never refused, never counted against a refusal predicate
    Family("guard_unsettled", RECOVERY, None, None),
    Family("router_overlap_capped", RECOVERY, None, None),
    Family("s02_fallback", RECOVERY, None, None),
    Family("s14_tail", RECOVERY, None, None),
    Family("s18_yield", RECOVERY, None, None),
    Family("s15_reinvite", RECOVERY, None, None),
    Family("s16_respeak", RECOVERY, None, None),
    Family("silence_prompt", PRESENCE_BOT, None, None),
    Family("silence_nudge", PRESENCE_BOT, None, None),
    Family("silence_goodbye", PRESENCE_BOT, None, None),
    Family("qna_nudge", PRESENCE_BOT, None, None),
)
FAMILIES: dict[str, Family] = {family.name: family for family in _FAMILY_LIST}
RECORD_ONLY = frozenset(
    name for name, family in FAMILIES.items() if family.kind in {RECOVERY, PRESENCE_BOT}
)

REASONS = frozenset({
    "admitted", "coalesced", "recorded_never_refused",
    "answer_key_spent", "answer_combined_spent", "answer_reserved_for_delivery",
    "interrupted_key_spent", "continuation_key_spent", "drift_key_spent",
    "delivery_combined_spent", "probe_key_spent", "probe_call_spent", "probe_essential_spent",
    "probe_action_conflict", "probe_already_reserved", "unchecked_write",
    "no_key", "advanced", "held",
    # M036 S24
    "missed_key_spent",
    # M036 S26
    "doubt_key_spent",
})


@dataclass(frozen=True)
class RepairVerdict:
    """Immutable. ``admitted`` False means the caller takes its existing
    no-repair path; ``coalesced`` means the same repair is re-authored with
    no new spend."""
    admitted: bool
    reason: str
    kind: str
    family: str
    question_key: str | None
    exchange_id: int | None
    seq: int
    coalesced: bool = False
    #: Boundary verdicts only: ``advance`` (commit) or ``hold`` (skip).
    action: str | None = None
    action_id: str | None = None
    essential: bool = False


class RepairLedger:
    """The single source of truth for bot-initiated re-ask budgets in one leg.

    Holds the coordinator's inherited counter dicts BY REFERENCE (test seams
    seed them) and is their only writer while installed. Every method is
    synchronous and has no clock: nothing here can add latency.
    """

    def __init__(
        self, *,
        answer_counts: MutableMapping[str, int],
        drift_counts: MutableMapping[str, int],
        interrupted_counts: MutableMapping[str, int],
        continuation_counts: MutableMapping[str, int],
        repeat_exchanges: MutableSet[int],
        probe_ledger: Any,
        answer_cap: Callable[[], int],
        log: Callable[..., None] | None = None,
        combined_cap: int = COMBINED_PER_KEY,
        interrupted_cap: int = INTERRUPTED_PER_KEY,
        continuation_cap: int = CONTINUATION_PER_KEY,
        drift_cap: int = DRIFT_PER_KEY,
    ) -> None:
        self._counters: dict[str, MutableMapping[str, int]] = {
            "answer": answer_counts, "drift": drift_counts,
            "interrupted": interrupted_counts, "continuation": continuation_counts,
        }
        self._repeat_exchanges = repeat_exchanges
        self._probe = probe_ledger
        self._answer_cap = answer_cap
        self._log = log
        self.combined_cap = int(combined_cap)
        self.interrupted_cap = int(interrupted_cap)
        self.continuation_cap = int(continuation_cap)
        self.drift_cap = int(drift_cap)
        self._seq = 0
        #: Spending admits, in sequence order (coalesced re-admits excluded).
        self.records: list[RepairVerdict] = []
        #: Record-only re-says (trace only; never read by a refusal predicate).
        self.recovery_records: list[RepairVerdict] = []
        self._taken: dict[tuple[str, str, int], RepairVerdict] = {}

    # ── read-only helpers ───────────────────────────────────────────────
    def count(self, counter: str, key: str) -> int:
        return int(self._counters[counter].get(key, 0))

    def combined(self, key: str) -> int:
        """The inherited combined hold count (answer + drift + interrupted)."""
        return self.count("answer", key) + self.count("drift", key) + self.count("interrupted", key)

    def answer_calls(self) -> int:
        return sum(1 for r in self.records if r.kind == ANSWER)

    def answer_open(self, key: str | None) -> bool:
        """THE answer-repair predicate: the turn hook's answer gate and the
        commit fence's fallback read exactly this (one predicate)."""
        if not isinstance(key, str):
            return False
        return (
            self.count("answer", key) < self._answer_cap()
            and self.combined(key) < self.combined_cap - 1
        )

    # ── decisions ───────────────────────────────────────────────────────
    def _next_seq(self) -> int:
        self._seq += 1
        return self._seq

    def _coalesce_key(self, family: Family, key: str | None, exchange_id: Any) -> tuple[str, str, int] | None:
        if family.group is None or not isinstance(key, str) or not isinstance(exchange_id, int):
            return None
        return (family.group, key, exchange_id)

    def _rule(self, family: Family, key: str, *, action_id: str | None, essential: bool) -> str:
        """The refusal reason, or ``admitted``. Never mutates."""
        name = family.name
        if family.kind == ANSWER:
            if name == "guard_heard":
                # Finalizer M2: today's rule exactly, no reserved slot.
                if self.count("interrupted", key) >= self.interrupted_cap:
                    return "interrupted_key_spent"
                return "admitted" if self.combined(key) < self.combined_cap else "answer_combined_spent"
            if name == "s24_missed" and any(
                    r.family == "s24_missed" and r.question_key == key for r in self.records):
                return "missed_key_spent"  # M036 S24: one per question, ever
            if name == "s26_doubt" and any(
                    r.family == "s26_doubt" and r.question_key == key for r in self.records):
                return "doubt_key_spent"  # M036 S26: one per question, ever
            if self.count("answer", key) >= self._answer_cap():
                return "answer_key_spent"
            if self.combined(key) >= self.combined_cap:
                return "answer_combined_spent"
            if self.combined(key) >= self.combined_cap - 1:
                return "answer_reserved_for_delivery"
            if name in {"s07_essential", "s13_followup"} or (
                    name == "s24_missed" and action_id is not None):
                verdict = self._probe.check(action_id, key, essential=essential)
                if verdict != "admissible":
                    return "probe_" + str(verdict)
            return "admitted"
        if family.kind == DELIVERY:
            combined = self.combined(key)
            if name == "interrupted_inherited":
                return "admitted" if self.count("interrupted", key) < self.interrupted_cap else "interrupted_key_spent"
            if name == "drift":
                if self.count("drift", key) >= self.drift_cap:
                    return "drift_key_spent"
                return "admitted" if combined < self.combined_cap else "delivery_combined_spent"
            if name == "router_overlap":
                if self.count("interrupted", key) >= self.interrupted_cap:
                    return "interrupted_key_spent"
                return "admitted" if combined < self.combined_cap else "delivery_combined_spent"
            if name == "router_continuation":
                return (
                    "admitted" if self.count("continuation", key) < self.continuation_cap
                    else "continuation_key_spent"
                )
            if name == "guard_unheard_continuation":
                if combined + self.count("continuation", key) >= self.combined_cap:
                    return "delivery_combined_spent"
                return (
                    "admitted" if self.count("continuation", key) < self.continuation_cap
                    else "continuation_key_spent"
                )
            if name == "guard_unheard_interrupted":
                if combined + self.count("continuation", key) >= self.combined_cap:
                    return "delivery_combined_spent"
                return (
                    "admitted" if self.count("interrupted", key) < self.interrupted_cap
                    else "interrupted_key_spent"
                )
            if name == "s13_interrupted":
                return (
                    "admitted" if self.count("interrupted", key) < self.interrupted_cap
                    else "interrupted_key_spent"
                )
        if family.kind == REQUESTED:
            # Today's S06 expression exactly (no reserved slot, no call bound).
            if self.count("answer", key) >= self._answer_cap():
                return "answer_key_spent"
            return "admitted" if self.combined(key) < self.combined_cap else "answer_combined_spent"
        raise ValueError("unrouted family: " + name)

    def decide(
        self, family_name: str, key: str | None, exchange_id: Any = None, *,
        action_id: str | None = None, essential: bool = False, log: bool = True,
    ) -> RepairVerdict:
        """Admit / refuse without mutating anything. A refusal is logged
        (``log=False`` only for a pure peek whose caller logs the outcome)."""
        family = FAMILIES[family_name]
        if family.kind in {RECOVERY, PRESENCE_BOT}:
            raise ValueError("record-only family: " + family_name)
        ex = exchange_id if isinstance(exchange_id, int) and not isinstance(exchange_id, bool) else None
        if not isinstance(key, str):
            verdict = RepairVerdict(False, "no_key", family.kind, family.name, None, ex, self._next_seq())
            if log:
                self._emit(verdict, "refused")
            return verdict
        if family.kind == REQUESTED and isinstance(ex, int) and ex in self._repeat_exchanges:
            return RepairVerdict(True, "coalesced", family.kind, family.name, key, ex,
                                 self._next_seq(), coalesced=True)
        ck = self._coalesce_key(family, key, ex)
        if ck is not None and ck in self._taken:
            return RepairVerdict(True, "coalesced", family.kind, family.name, key, ex,
                                 self._next_seq(), coalesced=True)
        reason = self._rule(family, key, action_id=action_id, essential=essential)
        verdict = RepairVerdict(
            reason == "admitted", reason, family.kind, family.name, key, ex, self._next_seq(),
            action_id=action_id, essential=bool(essential),
        )
        if verdict.admitted and family.name in {"answer_gate", "answer_gate_coalesced"} \
                and self.answer_calls() >= ANSWER_PER_CALL:
            # Review R3: the per-call ceiling is the owner's call on the
            # inherited gate; v1 only records that it would have refused.
            self._emit(verdict, "would_refuse", reason="answer_call_would_refuse")
        if log and not verdict.admitted:
            self._emit(verdict, "refused")
        return verdict

    def log_refusal(self, verdict: RepairVerdict) -> None:
        """Log a refusal a caller peeked with ``log=False``."""
        if not verdict.admitted:
            self._emit(verdict, "refused")

    def take(self, verdict: RepairVerdict) -> RepairVerdict:
        """Spend an admitted verdict: the ONLY writer of the inherited
        counters while the ledger is installed. A coalesced verdict spends
        nothing. Must run in the same synchronous step as its ``decide``."""
        if not verdict.admitted:
            raise ValueError("take() of a refused verdict")
        family = FAMILIES[verdict.family]
        key = verdict.question_key
        if verdict.coalesced:
            self._emit(verdict, "coalesced")
            return verdict
        assert isinstance(key, str)
        if family.counter is not None:
            counter = self._counters[family.counter]
            counter[key] = counter.get(key, 0) + 1
        if family.name in {"s07_essential", "s13_followup"} or (
                family.name == "s24_missed" and verdict.action_id is not None):
            self._probe.reserve(verdict.action_id, key, essential=verdict.essential)
        if family.kind == REQUESTED and isinstance(verdict.exchange_id, int):
            self._repeat_exchanges.add(verdict.exchange_id)
        ck = self._coalesce_key(family, key, verdict.exchange_id)
        if ck is not None:
            self._taken[ck] = verdict
        self.records.append(verdict)
        self._emit(verdict, "admitted")
        return verdict

    def admit(self, family_name: str, key: str | None, exchange_id: Any = None, **kwargs: Any) -> RepairVerdict:
        """``decide`` then ``take`` when admitted (one synchronous step)."""
        verdict = self.decide(family_name, key, exchange_id, **kwargs)
        return self.take(verdict) if verdict.admitted else verdict

    def write_unchecked(self, family_name: str, key: str, exchange_id: Any = None) -> RepairVerdict:
        """A site whose inherited code writes without a cap check at that
        point (it checked earlier, or is entered only under its cap). Still
        coalesced and still the only writer."""
        family = FAMILIES[family_name]
        ex = exchange_id if isinstance(exchange_id, int) and not isinstance(exchange_id, bool) else None
        ck = self._coalesce_key(family, key, ex)
        if (ck is not None and ck in self._taken) or (
            family.kind == REQUESTED and isinstance(ex, int) and ex in self._repeat_exchanges
        ):
            verdict = RepairVerdict(True, "coalesced", family.kind, family.name, key, ex,
                                    self._next_seq(), coalesced=True)
            self._emit(verdict, "coalesced")
            return verdict
        verdict = RepairVerdict(True, "unchecked_write", family.kind, family.name, key, ex, self._next_seq())
        return self.take(verdict)

    def record(self, family_name: str, key: str | None = None, exchange_id: Any = None) -> RepairVerdict:
        """A record-only re-say (recovery / silence ladder): never refused."""
        family = FAMILIES[family_name]
        if family.kind not in {RECOVERY, PRESENCE_BOT}:
            raise ValueError("not a record-only family: " + family_name)
        ex = exchange_id if isinstance(exchange_id, int) and not isinstance(exchange_id, bool) else None
        verdict = RepairVerdict(
            True, "recorded_never_refused", family.kind, family.name,
            key if isinstance(key, str) else None, ex, self._next_seq(),
        )
        self.recovery_records.append(verdict)
        self._emit(verdict, "recorded")
        return verdict

    # ── boundary verdicts (review R4) ───────────────────────────────────
    def stamp(self, action: str, key: str | None, exchange_id: Any, reason: str) -> RepairVerdict:
        """An immutable boundary verdict: ``advance`` (the hook authored the
        next question; the commit must land) or ``hold`` (the hook re-asks
        this key; the commit must be skipped)."""
        if action not in {ADVANCE, HOLD}:
            raise ValueError(action)
        ex = exchange_id if isinstance(exchange_id, int) and not isinstance(exchange_id, bool) else None
        return RepairVerdict(
            action == ADVANCE, reason, ANSWER, "boundary",
            key if isinstance(key, str) else None, ex, self._next_seq(), action=action,
        )

    @staticmethod
    def boundary_action(boundary: Any) -> str | None:
        """``advance`` / ``hold`` when the boundary carries a verdict for its
        OWN key and exchange; None otherwise (the fence then falls back to
        the one predicate)."""
        if not isinstance(boundary, dict):
            return None
        verdict = boundary.get(BOUNDARY_KEY)
        if not isinstance(verdict, RepairVerdict) or verdict.action not in {ADVANCE, HOLD}:
            return None
        question = boundary.get("question")
        if verdict.question_key != getattr(question, "key", None):
            return None
        if verdict.exchange_id != boundary.get("exchange_id"):
            return None
        return verdict.action

    # ── log ─────────────────────────────────────────────────────────────
    def _emit(self, verdict: RepairVerdict, outcome: str, *, reason: str | None = None) -> None:
        if self._log is None:
            return
        key = verdict.question_key
        family = FAMILIES.get(verdict.family)
        count = 0
        if isinstance(key, str) and family is not None:
            if family.counter is not None:
                count = self.count(family.counter, key)
        try:
            self._log(
                "unknown_event", error_type=LOG_TYPE,
                error_category=verdict.kind + "_" + outcome,
                rejection_reason=reason or verdict.reason,
                phase=verdict.family, turn_index=verdict.seq, option_count=count,
            )
        except Exception:  # noqa: BLE001 - a log failure never changes a decision
            pass
