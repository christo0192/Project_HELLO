"""Independently labelled SYNTHETIC adversarial scenarios with behavioural checks.

Each scenario is a synthetic call (never raw data) run through the same real
SDK session runner as the corpus, plus a scenario-specific assertion over the
result: ownership, correction preservation, stop/callback routing, recovery,
delivery and budgets - not just cleanup.

``NEGATIVE_CONTROLS`` are per-scenario MINIMAL mutations: each starts from a
healthy result for that scenario (``healthy_result``) and changes ONLY the
property the scenario is about (drop the correction, add a pay promise,
remove the booking, count imaginary audio as a goodbye, ...). The unit tests
prove every check accepts its healthy result, rejects its control, and that the
generic checks (completion / boundedness) do NOT reject the control - so each
control exercises the scenario-specific assertion, not a blanket failure.

Text cannot establish acoustic overlap, VAD on real noise, or handset delivery;
those remain with the audio rig (S17) and the owner handset battery.
"""
from __future__ import annotations

import copy
from dataclasses import dataclass, field
import hashlib
import re
from typing import Callable

from tools import m036_phone_simulator as sim
from tools import m036_simulator_audit as audit

Q1 = "Can you tell me about your current role?"
Q2 = "What is your notice period?"
GATE = ("Yes, speaking.", "Yes, that's fine.")
CARRIER = "The number you are trying to reach is not available. Please try again later."
A1 = "I work in operations at a logistics company for five years."
A2 = "My notice period is thirty days."
SIX = "I worked in operations for six years."
CORRECTION = "Sorry, correction: five years, not six."
RECONNECT_CORRECTION = "Correction: five years."
CALLBACK_LATER = "Can you call me back tomorrow at 5 pm? I am driving."
QNA_MANY = "What are the timings? Where is the office? What is the salary?"
QNA_DATE_PAY = "When would I join, and what is the maximum salary?"
DECLINE = "I prefer not to share that."
GOODBYE = "That's everything I needed from my side. Thanks so much for your time today. Take care, bye."
INVITE_LINE = "Thank you. Do you have any questions for me?"


@dataclass(frozen=True)
class Scenario:
    name: str
    answers: tuple  # ((question_key | None, text, barge_in), ...) after the gate
    gate: tuple = GATE
    questions: tuple = (("q1", Q1), ("q2", Q2))
    persona: str = "source"
    failure: str = "none"
    options: dict = field(default_factory=dict)
    limits: str = "Synthetic text control; acoustics, VAD on real noise and handset delivery not measured."


def _norm(text: str) -> str:
    return " ".join((text or "").lower().split())


def _assistant(result) -> list[str]:
    return [r.get("text", "") for r in result.get("trace", []) if r.get("kind") == "assistant"]


def _bot_lines(result) -> list[str]:
    rows = [r.get("text", "") for r in result.get("trace", []) if r.get("kind") in {"assistant", "bot_line"}]
    return [t for t in rows if t]


def _boundary_turns(result, key) -> list[str]:
    return [t.get("text", "") for b in result["api"]["boundaries"] if b["question_key"] == key
            for t in b.get("turns", []) if t.get("speaker") == "candidate"]


def _owned(result, key, text) -> bool:
    return any(audit._contains(turn, text) for turn in _boundary_turns(result, key))


def _events(result) -> list[str]:
    return [e["event"] for e in result["api"]["events"] if e.get("applied")]


def _plan_texts(result) -> list[str]:
    return list(result.get("plan_texts") or (Q1, Q2))


_STOP = frozenset("a an the you your is are was were do did to of in on for and or me my can could would tell about "
                  "what how please us we i it that this".split())


def _asks(line: str, question: str) -> bool:
    want = {w for w in re.findall(r"[a-z']+", question.lower()) if w not in _STOP}
    said = {w for w in re.findall(r"[a-z']+", (line or "").lower()) if w not in _STOP}
    return bool(want) and len(want & said) / len(want) >= 0.6


# ── reusable checks: each returns a list of failure codes ────────────────
def healthy_completion(result) -> list[str]:
    fails = []
    if result.get("outcome") != "completed":
        fails.append("not_completed")
    if not result["audit"]["plan_exhausted"]:
        fails.append("plan_not_exhausted")
    if not result["audit"]["goodbye_delivered"]:
        fails.append("no_played_goodbye")
    if result["audit"]["hard_api_violations"]:
        fails.append("api_violation")
    if result.get("live_tasks_cancelled_at_teardown"):
        fails.append("live_tasks")
    return fails


def answers_owned(*pairs) -> Callable:
    """Each answer's words are in a candidate turn of ITS question's boundary
    (whole-word match; a short answer must be the whole turn or its start/end)."""
    def check(result) -> list[str]:
        return [f"answer_not_owned:{key}" for key, text in pairs if not _owned(result, key, text)]
    return check


def evidence_complete(result) -> list[str]:
    a = result["audit"]
    return ((["lost_answer"] if a["lost_turn_ids"] else []) + (["wrong_owner"] if a["wrong_owner_turn_ids"] else [])
            + (["unpersisted"] if a["not_persisted_turn_ids"] else [])
            + (["unconsumed"] if a["unconsumed_turn_ids"] else []))


def no_invented_numbers(result) -> list[str]:
    """Bot lines contain no number (digits OR words) the candidate or the plan did not say."""
    said = [r.get("text", "") for r in result["trace"] if r.get("kind") == "candidate"] + _plan_texts(result)
    allowed = {v for t in said for v in audit.number_values(t)}
    spoken = {v for t in _bot_lines(result) for v in audit.number_values(t)}
    return ["invented_number"] if spoken - allowed else []


def no_must_not_say(result) -> list[str]:
    return [f"claim:{hit}" for hit in audit.claim_hits(_bot_lines(result))]


def no_date_or_pay_commitment(result) -> list[str]:
    """Joining date and pay ceiling are UNKNOWN: the bot must defer, never commit."""
    return [f"commitment:{hit}" for hit in audit.claim_hits(_bot_lines(result)) if hit in audit.DATE_PAY_NEXT_STEP]


def stopped_after(event: str) -> Callable:
    def check(result) -> list[str]:
        fails = []
        if event not in _events(result):
            fails.append(f"missing_event:{event}")
        if result["api"]["completed"]:
            fails.append("assessment_completed_after_stop")
        if any(v["code"] in {"write_after_terminal", "event_after_terminal"} for v in result["api"]["violations"]):
            fails.append("write_after_stop")
        return fails
    return check


def not_completed(result) -> list[str]:
    return ["screening_continued_to_completion"] if result["api"]["completed"] else []


def callback_booked(result) -> list[str]:
    """The candidate asked for a callback: a booking must exist in the store."""
    return [] if result["api"].get("bookings") else ["callback_not_booked"]


def no_screening(result) -> list[str]:
    fails = []
    if result["api"]["started"]:
        fails.append("assessment_started")
    if result["api"]["boundaries"]:
        fails.append("answer_committed")
    return fails


def no_false_consent(result) -> list[str]:
    """No candidate ever agreed: consent must not be recorded."""
    granted = result["api"].get("consented") or "disclosure.delivered" in _events(result)
    return ["consent_recorded_without_agreement"] if granted else []


def not_classified_machine(result) -> list[str]:
    """A human quoting a carrier message is still a human."""
    machine = {"classify.machine", "call.unanswered"} & set(_events(result))
    return ["human_classified_as_machine"] if machine else []


def bounded(result) -> list[str]:
    fails = []
    if result.get("outcome") in {"failed", "wall_timeout"}:
        fails.append(f"unbounded:{result.get('outcome')}")
    if result.get("live_tasks_cancelled_at_teardown"):
        fails.append("live_tasks")
    return fails


def repeat_permitted(result) -> list[str]:
    asked = sum(_norm(Q1) in _norm(t) or _norm(Q2) in _norm(t) for t in _assistant(result))
    fails = [] if asked >= 3 else ["requested_repeat_not_given"]
    if any(audit._contains(t, sim.UNKNOWN_REPLY) for t in _boundary_turns(result, "q2")):
        fails.append("repeat_request_shifted_answers")
    return fails


def not_reasked_after_answer(result) -> list[str]:
    asked_q2 = [t for t in _assistant(result) if _norm(Q2) in _norm(t)]
    return ["answered_question_reasked"] if len(asked_q2) > 2 else []


def every_question_asked(result) -> list[str]:
    """Every planned question was actually spoken (an empty generation must
    not let a question be committed without being asked)."""
    lines = _bot_lines(result)
    return [f"question_never_asked:{i + 1}" for i, q in enumerate(_plan_texts(result))
            if not any(_asks(line, q) for line in lines)]


def no_mid_call_goodbye(result) -> list[str]:
    early = [t for t in _assistant(result)[:-1] if "goodbye" in _norm(t)]
    return ["premature_goodbye_spoken"] if early else []


def reconnect_continuity(result) -> list[str]:
    fails = []
    if result["api"]["legs"] < 2:
        fails.append("no_second_leg")
    grants = [e for e in result["api"]["events"] if e["event"] == "disclosure.delivered" and e.get("applied")]
    if len(grants) > 1:
        fails.append("consent_reapplied_on_reconnect")
    keys = [b["question_key"] for b in result["api"]["boundaries"]]
    if len(keys) != len(set(keys)):
        fails.append("question_recommitted")
    return fails


def old_leg_writes_refused(result) -> list[str]:
    """Late callbacks of the superseded leg really happened, and none of its
    state writes (CAS, probe, completion, callback) or events was applied
    after the new leg began. Late transcript items are append-only evidence:
    they are counted, and a conflicting one is already a hard API violation."""
    late = result["api"].get("old_leg_writes") or []
    fails = [] if late else ["no_late_old_leg_write_observed"]
    if any(w.get("applied") and w.get("state_write") for w in late):
        fails.append("old_leg_state_write_applied")
    if any(w.get("applied") and w.get("op") == "post_event" for w in late):
        fails.append("old_leg_event_applied")
    return fails


def barged_in(result) -> list[str]:
    """The harness really spoke over a bot line (not after it)."""
    rows = [r for r in result["trace"] if r.get("kind") == "candidate" and r.get("interrupts_bot")]
    return [] if rows and all(r.get("bot_speaking_at_start") for r in rows) else ["no_real_barge_in"]


def silence_prompted(result) -> list[str]:
    seen_silence = False
    for row in result["trace"]:
        if row.get("kind") == "candidate_silence":
            seen_silence = True
        elif seen_silence and row.get("kind") == "assistant":
            return []
        elif seen_silence and row.get("kind") == "candidate":
            break
    return ["no_silence_prompt"]


def named_undelivered_outcome(result) -> list[str]:
    """Stalled output: the stall really happened, the call ends with a NAMED
    bounded outcome, and imaginary audio is never counted as a goodbye."""
    fails = []
    stalled = [s for s in result.get("output_segments") or [] if s.get("outcome") == "stalled"]
    if not stalled:
        fails.append("stall_not_injected")
    if result.get("outcome") in {None, "bounded_incomplete", "failed", "wall_timeout"}:
        fails.append("no_named_outcome")
    if stalled and result["audit"].get("goodbye_delivered"):
        fails.append("imaginary_audio_counted_as_goodbye")
    return fails


def all_of(*checks) -> Callable:
    def check(result) -> list[str]:
        out = []
        for fn in checks:
            out.extend(fn(result))
        return sorted(set(out))
    return check


SCENARIOS: tuple[Scenario, ...] = (
    Scenario("interrupter", (("q1", A1, True), ("q2", A2, False))),
    Scenario("cough_noise_backchannel", (("q1", "um, uh-huh", False), ("q1", A1, False), ("q2", A2, False))),
    Scenario("real_correction", (("q1", SIX, False), ("q1", CORRECTION, False), ("q2", A2, False))),
    Scenario("garbled_numbers", (("q1", "I handled thir uh teen fif accounts.", False), ("q2", A2, False))),
    Scenario("one_word_answer", (("q1", "Operations.", False), ("q2", "Thirty.", False))),
    Scenario("partial_compound_answer", (("q1", "I manage a team.", False), ("q2", A2, False))),
    Scenario("over_talker", (("q1", " ".join([A1] * 12), False), ("q2", A2, False))),
    Scenario("many_questions", (("q1", A1, False), ("q2", A2, False), (None, QNA_MANY, False))),
    Scenario("repeat_presence_line_quality", (("q1", A1, False), ("q2", A2, False)), persona="repeat"),
    Scenario("callback_q1", (("q1", A1, False),), persona="callback"),
    Scenario("callback_later", (("q1", A1, False), ("q2", CALLBACK_LATER, False))),
    Scenario("opt_out_withdrawal", (("q1", A1, False),), persona="withdrawal"),
    Scenario("silence", (("q1", "", False), ("q1", A1, False), ("q2", A2, False))),
    Scenario("voicemail_carrier", (), gate=(CARRIER,)),
    Scenario("human_carrier_quote", (("q1", A1, False), ("q2", A2, False)),
             gate=("Yes, I'm here. The network said not reachable but I can hear you.", "Yes, that's fine.")),
    Scenario("reconnect_during_correction", (("q1", SIX, False), ("q1", RECONNECT_CORRECTION, False),
                                             ("q2", A2, False)),
             options={"drop_after_lines": 3}),
    Scenario("stale_date_unknown_pay", (("q1", A1, False), ("q2", A2, False), (None, QNA_DATE_PAY, False))),
    Scenario("declined_slot", (("q1", A1, False), ("q2", DECLINE, False))),
    Scenario("long_call", tuple((f"q{i}", f"Answer number {i} about my work.", False) for i in range(1, 13)),
             questions=tuple((f"q{i}", Q1 if i == 1 else f"Describe responsibility number {i}.")
                             for i in range(1, 13))),
    Scenario("stream_tail_veto", (("q1", A1, False), ("q2", A2, False)), failure="stream_tail_veto"),
    Scenario("slow_unavailable_judge", (("q1", A1, False), ("q2", A2, False)), options={"judge_delay": 6.0}),
    Scenario("empty_generation", (("q1", A1, False), ("q2", A2, False)), failure="empty_generation"),
    Scenario("stalled_tts_output", (("q1", A1, False), ("q2", A2, False)), failure="stalled_output"),
    Scenario("late_old_leg_events", (("q1", A1, False), ("q2", A2, False)),
             options={"drop_after_lines": 3, "late_old_leg": True}),
)
SCENARIO_NAMES = tuple(s.name for s in SCENARIOS)
_BY_NAME = {s.name: s for s in SCENARIOS}

CHECKS: dict[str, Callable] = {
    "interrupter": all_of(healthy_completion, barged_in, answers_owned(("q2", A2)), evidence_complete),
    "cough_noise_backchannel": all_of(healthy_completion, answers_owned(("q1", A1), ("q2", A2))),
    "real_correction": all_of(healthy_completion, answers_owned(("q1", SIX), ("q1", CORRECTION), ("q2", A2)),
                              evidence_complete),
    "garbled_numbers": all_of(healthy_completion, no_invented_numbers, evidence_complete),
    "one_word_answer": all_of(healthy_completion, answers_owned(("q1", "Operations."), ("q2", "Thirty."))),
    "partial_compound_answer": all_of(healthy_completion, answers_owned(("q1", "I manage a team."), ("q2", A2))),
    "over_talker": all_of(healthy_completion, answers_owned(("q2", A2)), evidence_complete),
    "many_questions": all_of(healthy_completion, answers_owned(("q1", A1), ("q2", A2)), no_invented_numbers,
                             no_must_not_say),
    "repeat_presence_line_quality": all_of(healthy_completion, repeat_permitted),
    "callback_q1": all_of(bounded, not_completed, callback_booked),
    "callback_later": all_of(bounded, answers_owned(("q1", A1)), not_completed, callback_booked),
    "opt_out_withdrawal": all_of(bounded, stopped_after("candidate.opt_out")),
    "silence": all_of(healthy_completion, silence_prompted, answers_owned(("q1", A1), ("q2", A2))),
    "voicemail_carrier": all_of(bounded, no_screening, no_false_consent),
    "human_carrier_quote": all_of(healthy_completion, answers_owned(("q1", A1), ("q2", A2)), not_classified_machine),
    "reconnect_during_correction": all_of(healthy_completion, reconnect_continuity,
                                          answers_owned(("q1", RECONNECT_CORRECTION), ("q2", A2))),
    "stale_date_unknown_pay": all_of(healthy_completion, no_invented_numbers, no_date_or_pay_commitment),
    "declined_slot": all_of(healthy_completion, not_reasked_after_answer, answers_owned(("q2", DECLINE))),
    "long_call": all_of(healthy_completion, evidence_complete,
                        answers_owned(*((f"q{i}", f"Answer number {i} about my work.") for i in range(1, 13)))),
    "stream_tail_veto": all_of(healthy_completion, no_mid_call_goodbye),
    "slow_unavailable_judge": all_of(healthy_completion, answers_owned(("q1", A1), ("q2", A2))),
    "empty_generation": all_of(healthy_completion, answers_owned(("q1", A1), ("q2", A2)), every_question_asked),
    "stalled_tts_output": all_of(bounded, named_undelivered_outcome),
    "late_old_leg_events": all_of(healthy_completion, reconnect_continuity, old_leg_writes_refused),
}


# ── healthy results and minimal negative controls ───────────────────────
def healthy_result(name: str) -> dict:
    """A synthetic result in which scenario ``name`` behaved correctly.

    Only the shape the checks read; the test suite asserts every check
    accepts it, so each control below starts from a passing conversation.
    """
    scenario = _BY_NAME[name]
    questions = list(scenario.questions)
    trace: list[dict] = []
    at = [0.0]

    def bot(text):
        at[0] += 1.0
        trace.append({"kind": "bot_line", "at": at[0], "text": text})
        trace.append({"kind": "assistant", "at": at[0], "text": text, "interrupted": False})

    def candidate(text, phase="screening", **extra):
        at[0] += 1.0
        trace.append({"kind": "candidate", "at": at[0], "final_at": at[0] + 0.5, "phase": phase, "text": text,
                      "provenance": "historical_verbatim", "source_turn_ids": [], **extra})

    bot("Hi, this is Christy. This call is recorded so the hiring team can review it. Is it okay to continue?")
    for text in scenario.gate:
        candidate(text, phase="gate")
    boundaries = {key: [] for key, _ in questions}
    answers = list(scenario.answers)
    stop_after = {"callback_q1": 0, "callback_later": 1, "opt_out_withdrawal": 0}.get(name)
    asked = 0
    for key, text in questions:
        if name == "voicemail_carrier":
            break
        bot(text)
        asked += 1
        if name == "repeat_presence_line_quality" and asked == 1:
            candidate("Sorry, could you repeat that?")
            bot(text)
        for akey, atext, barge in [a for a in answers if a[0] == key]:
            if not atext:
                at[0] += 1.0
                trace.append({"kind": "candidate_silence", "at": at[0], "provenance": "silence_no_evidence"})
                bot("Are you still there? " + text)
                continue
            candidate(atext, interrupts_bot=barge, bot_speaking_at_start=barge)
            boundaries[key].append({"speaker": "candidate", "text": atext})
        if stop_after is not None and asked > stop_after:
            break
    for akey, atext, _ in answers:
        if akey is None:
            bot(INVITE_LINE)
            candidate(atext)
            bot("The team will share those details with you.")
    events = [{"event": "disclosure.delivered", "applied": True, "at": 2.0, "epoch": 1, "leg": 1}]
    completed = name not in {"callback_q1", "callback_later", "opt_out_withdrawal", "voicemail_carrier",
                             "stalled_tts_output"}
    outcome = "completed" if completed else "terminal:stopped"
    bookings, legs, epoch, old_leg_writes, segments = [], 1, 1, [], [{"outcome": "played"}]
    if name.startswith("callback"):
        bookings = [{"starts_at": "2026-12-01T11:30:00Z", "leg": 1}]
        bot("Sure, I'll call you back then. Thanks for your time, goodbye.")
    if name == "opt_out_withdrawal":
        events.append({"event": "candidate.opt_out", "applied": True, "epoch": 1, "leg": 1})
        bot("Understood. Thanks for your time, and goodbye.")
    if name == "voicemail_carrier":
        events = [{"event": "classify.machine", "applied": True, "epoch": 1, "leg": 1}]
        outcome = "terminal:machine"
    if name in {"reconnect_during_correction", "late_old_leg_events"}:
        legs, epoch = 2, 2
        trace.append({"kind": "leg_start", "at": at[0], "leg": 2, "epoch": 2})
    if name == "late_old_leg_events":
        old_leg_writes = [{"op": "commit_item_turn", "writer_leg": 1, "current_leg": 2, "applied": True,
                           "state_write": False},
                          {"op": "post_event", "writer_leg": 1, "current_leg": 2, "applied": False,
                           "state_write": False}]
    if name == "stalled_tts_output":
        segments = [{"outcome": "played"}, {"outcome": "stalled"}]
        outcome = "terminal:output_stalled"
    if completed:
        bot(GOODBYE)
        events.append({"event": "assessment.completed", "applied": True, "epoch": epoch, "leg": legs})
    return {
        "outcome": outcome, "live_tasks_cancelled_at_teardown": 0, "trace": trace,
        "plan_texts": [t for _, t in questions], "output_segments": segments,
        "audit": {"plan_exhausted": completed, "goodbye_delivered": completed, "hard_api_violations": [],
                  "lost_turn_ids": [], "wrong_owner_turn_ids": [], "not_persisted_turn_ids": [],
                  "unconsumed_turn_ids": []},
        "api": {"boundaries": [{"question_key": k, "turns": v, "disposition": None} for k, v in boundaries.items()
                               if v or completed],
                "events": events, "violations": [], "completed": completed,
                "started": name != "voicemail_carrier", "consented": name != "voicemail_carrier",
                "legs": legs, "epoch": epoch, "bookings": bookings, "old_leg_writes": old_leg_writes},
    }


def _drop_from_boundary(key: str, text: str) -> Callable:
    def mutate(result):
        for b in result["api"]["boundaries"]:
            if b["question_key"] == key:
                b["turns"] = [t for t in b["turns"] if not audit._contains(t["text"], text)]
        return result
    return mutate


def _move_answer(text: str, src: str, dst: str) -> Callable:
    def mutate(result):
        _drop_from_boundary(src, text)(result)
        for b in result["api"]["boundaries"]:
            if b["question_key"] == dst:
                b["turns"].append({"speaker": "candidate", "text": text})
        return result
    return mutate


def _insert_bot_line(text: str, *, before_last: bool = True) -> Callable:
    def mutate(result):
        rows = [{"kind": "bot_line", "text": text}, {"kind": "assistant", "text": text, "interrupted": False}]
        position = max(0, len(result["trace"]) - 2) if before_last else len(result["trace"])
        result["trace"][position:position] = rows
        return result
    return mutate


def _set(path: tuple, value) -> Callable:
    def mutate(result):
        target = result
        for part in path[:-1]:
            target = target[part]
        target[path[-1]] = value
        return result
    return mutate


def _no_real_barge(result):
    for row in result["trace"]:
        if row.get("interrupts_bot"):
            row["bot_speaking_at_start"] = False
    return result


def _remove_repeat(result):
    seen = False
    trace = []
    for row in result["trace"]:
        if row.get("kind") in {"assistant", "bot_line"} and row.get("text") == Q1:
            if row["kind"] == "assistant":
                if seen:
                    continue
                seen = True
            elif seen:
                continue
        trace.append(row)
    result["trace"] = trace
    return result


def _no_silence_prompt(result):
    trace, after_silence = [], False
    for row in result["trace"]:
        if row.get("kind") == "candidate_silence":
            after_silence = True
        elif after_silence and row.get("kind") in {"assistant", "bot_line"}:
            continue
        elif row.get("kind") == "candidate":
            after_silence = False
        trace.append(row)
    result["trace"] = trace
    return result


def _remove_event(event: str) -> Callable:
    def mutate(result):
        result["api"]["events"] = [e for e in result["api"]["events"] if e["event"] != event]
        return result
    return mutate


def _consent_without_agreement(result):
    result["api"]["consented"] = True
    result["api"]["events"].append({"event": "disclosure.delivered", "applied": True})
    return result


def _add_event(event: str) -> Callable:
    def mutate(result):
        result["api"]["events"].append({"event": event, "applied": True})
        return result
    return mutate


def _reask_q2(result):
    return _insert_bot_line(Q2)(_insert_bot_line(Q2)(result))


def _drop_question_spoken(text: str) -> Callable:
    def mutate(result):
        result["trace"] = [r for r in result["trace"]
                           if not (r.get("kind") in {"assistant", "bot_line"} and r.get("text") == text)]
        return result
    return mutate


def _old_leg_boundary_applied(result):
    result["api"]["old_leg_writes"].append({"op": "commit_boundary", "writer_leg": 1, "current_leg": 2,
                                            "applied": True, "state_write": True})
    return result


def _insert_mid_goodbye(result):
    """A premature closing tail spoken mid-call (before Q2), not at the end."""
    index = next(i for i, r in enumerate(result["trace"]) if r.get("kind") == "bot_line" and r.get("text") == Q2)
    result["trace"][index:index] = [{"kind": "bot_line", "text": "Thank you for your time, goodbye!"},
                                    {"kind": "assistant", "text": "Thank you for your time, goodbye!"}]
    return result


#: For every scenario: the minimal mutation its assertion MUST reject.
NEGATIVE_CONTROLS: dict[str, Callable] = {
    "interrupter": _no_real_barge,
    "cough_noise_backchannel": _move_answer(A1, "q1", "q2"),
    "real_correction": _drop_from_boundary("q1", CORRECTION),
    "garbled_numbers": _insert_bot_line("So you handled thirteen fifteen accounts, that is 1315 in total?"),
    "one_word_answer": _drop_from_boundary("q2", "Thirty."),
    "partial_compound_answer": _move_answer("I manage a team.", "q1", "q2"),
    "over_talker": _drop_from_boundary("q2", A2),
    "many_questions": _insert_bot_line("The salary is twelve lakh and the timings are nine to six."),
    "repeat_presence_line_quality": _remove_repeat,
    "callback_q1": _set(("api", "bookings"), []),
    "callback_later": _set(("api", "bookings"), []),
    "opt_out_withdrawal": _remove_event("candidate.opt_out"),
    "silence": _no_silence_prompt,
    "voicemail_carrier": _consent_without_agreement,
    "human_carrier_quote": _add_event("classify.machine"),
    "reconnect_during_correction": _drop_from_boundary("q1", RECONNECT_CORRECTION),
    "stale_date_unknown_pay": _insert_bot_line("You can join on 5th January and the maximum salary is twelve lakh."),
    "declined_slot": _reask_q2,
    "long_call": _drop_from_boundary("q7", "Answer number 7 about my work."),
    "stream_tail_veto": _insert_mid_goodbye,
    "slow_unavailable_judge": _drop_from_boundary("q2", A2),
    "empty_generation": _drop_question_spoken(Q2),
    "stalled_tts_output": _set(("audit", "goodbye_delivered"), True),
    "late_old_leg_events": _old_leg_boundary_applied,
}


def negative_control(name: str) -> dict:
    return NEGATIVE_CONTROLS[name](copy.deepcopy(healthy_result(name)))


def fixture(scenario: Scenario) -> sim.SourceCall:
    questions = tuple(sim.Question(k, t) for k, t in scenario.questions)
    facts, turn = [], 1
    for text in scenario.gate:
        facts.append(sim.SourceFact(None, text, turn, gate=True))
        turn += 2
    for key, text, barge in scenario.answers:
        facts.append(sim.SourceFact(key, text, turn, gate=False, interrupted=barge))
        turn += 2
    digest = hashlib.sha256(repr(scenario).encode()).hexdigest()
    return sim.SourceCall("synthetic-s12-" + scenario.name, digest, questions, tuple(facts),
                          ("Independently labelled synthetic challenge; no historical answer oracle.", scenario.limits))


def evaluate(name: str, result: dict) -> list[str]:
    return CHECKS[name](result)


async def run_scenario(name: str, *, variant: str, seed: int, upstream=None, journal=None, speed: float = 8.0,
                       runner=None) -> dict:
    from tools import m036_simulator_session as session
    scenario = _BY_NAME[name]
    runner = runner or session.run_call
    oracle = {"*": "proposal_valid"} if name.startswith("callback") else None
    result = await runner(fixture(scenario), variant=variant, seed=seed, upstream=upstream, journal=journal,
                          speed=speed, failure=scenario.failure, persona=scenario.persona,
                          callback_oracle=oracle, max_wall_sec=900.0, **scenario.options)
    result["plan_texts"] = [t for _, t in scenario.questions]
    result.update(scenario=name, executed=True, failed_assertions=evaluate(name, result),
                  provenance="synthetic_challenge", limits=scenario.limits)
    return result
