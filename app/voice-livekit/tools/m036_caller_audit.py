"""M036 responsive caller: audits for the new line states. Pure Python.

Runs ONLY in responsive mode (stored as ``result["responsive_audit"]``); the
recorded-mode ``audit_call`` is untouched and still audits every recorded line
with its unchanged rules (lost, wrong owner, not persisted, unconsumed).

New strict codes (none loosens an existing one):
- ``generated_lost`` / ``generated_wrong_owner`` / ``generated_unpersisted``:
  a generated fact-bearing line re-audited by the UNCHANGED ``audit_call`` as
  a synthetic source turn owned by the key it answered;
- ``unjustified_not_needed``: a recorded line marked not needed whose facts
  (numbers, card quotes, negotiable cues) are not in persisted candidate text
  of its question at the end of the call (challenge M5);
- bot behaviour codes the responsive caller can now see: an unwarranted
  re-ask beyond the recorded call's own count, a say-back of a value never
  said, a question different from the bot's objective, "are you there?"
  right after an answer, an annoyed hang-up after repeated re-asks, a
  generation cap caused by a bot loop, and an answer that had to be given
  again because the first delivery never reached its question;
- ``unheard_question_answered``: must be 0 (the caller never answers a
  question it did not hear).
"""
from __future__ import annotations

import types
from typing import Any

from tools import m036_caller_persona as persona
from tools import m036_caller_validity as val
from tools.m036_phone_simulator import SourceFact
from tools.m036_simulator_audit import audit_call, is_pure_control_utterance, number_values, tokens

SYNTHETIC_BASE = 100_000
FAILURE_CODES = ("generated_lost", "generated_wrong_owner", "generated_unpersisted", "unjustified_not_needed",
                 "bot_reask_after_answer", "bot_repair_after_answer", "bot_sayback_unsupported",
                 "bot_text_objective_mismatch",
                 "unheard_question_answered", "presence_after_content", "caller_exhausted_by_bot_loop",
                 "caller_lost_patience", "answer_needed_redelivery", "passed_with_missing_fact")
INVALID_CAUSES = ("caller_generation_cap", "caller_guard_escape", "card_low_trust", "caller_cap_refused")
_LEADS = ("like i said", "as i said", "i already told you", "i've already answered that", "yes that's right",
          "yes correct", "oh and about the earlier question", "also on that earlier point")


def strip_lead(text: str) -> str:
    words = tokens(text)
    for lead in sorted(_LEADS, key=len, reverse=True):
        lw = tokens(lead)
        if words[:len(lw)] == lw:
            raw = text
            # Drop the same number of words from the raw text.
            parts = raw.split()
            return " ".join(parts[len(lw):]) if len(parts) > len(lw) else ""
    return text


def server_view(ledger: dict) -> val.ServerView:
    boundary_text, covered = [], []
    for b in ledger.get("boundaries", []) or []:
        text = " ".join(t.get("text", "") for t in b.get("turns", []) if t.get("speaker") == "candidate")
        boundary_text.append((b.get("question_key"), text))
        if b.get("covered_question_keys"):
            covered.append((b.get("question_key"), tuple(b.get("covered_question_keys") or ())))
    return val.ServerView(boundary_text=tuple(boundary_text), covered=tuple(covered))


def assert_turn_ids(call: Any) -> None:
    """Synthetic re-audit ids can never collide with a corpus turn id (20g)."""
    if any(f.turn_id >= SYNTHETIC_BASE for f in call.facts):
        raise ValueError("source turn id at or above the synthetic base")


def _fact_line(line: dict) -> bool:
    kind = line.get("generated_kind")
    if line.get("line_state") != "generated" or not (line.get("text") or "").strip():
        return False
    if kind in {"card_quote", "model", "reuse"}:
        return True
    return bool(line.get("card_fact_ids")) or bool(number_values(line.get("text") or "")) and kind != "template" \
        or (line.get("decision_reason") == "sayback_correction")


def audit_responsive(call: Any, *, trace: list[dict], ledger: dict, lines: list[dict], accounted: list[dict],
                     journal: list[dict], summary: dict, card: dict, table: dict | None = None,
                     carry_labels: int | None = None) -> dict:
    from tools.m036_caller_responsive import (ResponsiveCandidateScript, is_answer_content, is_request_line,
                                              ledger_justifies)
    assert_turn_ids(call)
    keys = [q.key for q in call.questions]
    rows = [r for r in trace if r.get("kind") == "candidate"]
    view = server_view(ledger)
    helper = ResponsiveCandidateScript(call, card=card, seed=0, table=table)
    facts = {f.turn_id: f for f in call.facts}
    counters = summary.get("counters") or {}

    # ── 1. generated fact-bearing lines, through the unchanged audit ──
    synth_facts, synth_trace, synth_ids = [], [], {}
    index = 0
    for row in trace:
        if row.get("kind") == "candidate" and _fact_line(row):
            index += 1
            turn_id = SYNTHETIC_BASE + index
            text = strip_lead(row.get("text") or "")
            if text.strip() and row.get("answer_key") in keys:
                synth_facts.append(SourceFact(row.get("answer_key"), text, turn_id))
                synth_ids[turn_id] = {"text_words": len(tokens(text)), "kind": row.get("generated_kind"),
                                      "answer_key": row.get("answer_key"), "reason": row.get("decision_reason")}
                synth_trace.append({**row, "provenance": "historical_verbatim", "source_turn_ids": [turn_id]})
                continue
        synth_trace.append({**row, "provenance": "m036_responsive_other"} if row.get("kind") == "candidate" else row)
    generated = {"lost": [], "wrong_owner": [], "unpersisted": [], "per_line": []}
    if synth_facts:
        synth_call = types.SimpleNamespace(questions=call.questions, facts=tuple(synth_facts))
        synth = audit_call(synth_call, trace=synth_trace, ledger=ledger, script_accounted=[], lines=[],
                           tts_requests=[], segments=[], goodbye_shape=lambda _t: False, legal=None,
                           carry_labels=carry_labels)
        per_line = [{**r, **synth_ids.get(r["source_turn_id"], {})} for r in synth["per_fact"]]
        # A correction of a say-back is audited strictly on the said-back key
        # (design risk 6): filed on the current key it is a wrong owner.
        corrections = {r["source_turn_id"] for r in per_line if r.get("reason") == "sayback_correction"
                       and r["status"] == "late_correction_other_key"}
        generated.update(lost=synth["lost_turn_ids"],
                         wrong_owner=sorted(set(synth["wrong_owner_turn_ids"]) | corrections),
                         unpersisted=synth["not_persisted_turn_ids"], per_line=per_line)

    # ── 1b. late additions (M5): a passed recorded line the candidate added
    # later. When its question has NO stored candidate answer at all (the bot
    # skipped it) and the fact is not stored there either, the skip lost a
    # fact. A question that has an answer and gets a late extra filed on the
    # next key stays today's accepted late_correction_other_key. ──
    missing = []
    for row in rows:
        if row.get("decision_reason") != "late_addition":
            continue
        for turn_id in row.get("source_turn_ids", []):
            fact = facts.get(turn_id)
            if fact is None or not is_answer_content(fact.text) or \
                    ledger_justifies(fact.text, view.text_for(fact.question_key)):
                continue
            if not view.text_for(fact.question_key).strip():
                missing.append(turn_id)

    # ── 2. not-needed rows, re-justified on the FINAL ledger ──
    not_needed, unjustified = [], []
    for row in accounted:
        reason = row.get("reason") or ""
        if not reason.startswith("not_needed:"):
            continue
        fact = facts.get(row["source_turn_id"])
        # Review M-6: a non-control line is justified by the FINAL ledger
        # alone (its own words, or its numbers and cues, stored on its own or
        # a covering key); the card's completeness plays no part.
        justified = fact is not None and (not fact.text.strip() or is_request_line(fact.text)
                                          or ledger_justifies(fact.text, view.text_for(fact.question_key)))
        not_needed.append({"source_turn_id": row["source_turn_id"], "reason": reason[len("not_needed:"):],
                           "justified": justified})
        if not justified:
            unjustified.append(row["source_turn_id"])

    # ── 3. bot behaviour the responsive caller exposes ──
    slots = persona.slot_keys(call)
    recorded_counts = val.recorded_reasks(call, table, slot_keys=slots)
    reask = counters.get("bot_reask_after_answer") or {}
    excess = {k: n - recorded_counts.get(k, 0) for k, n in reask.items() if n > recorded_counts.get(k, 0)}
    recorded_repairs = val.recorded_reasks(call, table, repairs=True, slot_keys=slots)
    repair = counters.get("bot_repair_after_answer") or {}
    repair_excess = {k: n - recorded_repairs.get(k, 0) for k, n in repair.items() if n > recorded_repairs.get(k, 0)}
    # Independent of the decider (review M-2): the audit re-reads the HEARD
    # words itself. A content reply to a lost-audio turn on which no question
    # sentence of the full bot text was heard whole is an unheard answer.
    unheard_answered = 0
    for j in journal:
        if not j.get("lost_audio"):
            continue
        content = j.get("line_state") == "recorded" or (
            j.get("line_state") == "generated" and j.get("answer_key")
            and not str(j.get("reason", "")).startswith("unheard"))
        if not content:
            continue
        if "heard_text" in j:
            full = j.get("full_text") or ""
            asked = any(val.is_question(s) for s in val.split_sentences(full))
            if asked and not val.complete_questions_heard(j.get("heard_text") or "", full):
                unheard_answered += 1
        elif j.get("full_question") and not j.get("heard_question"):
            unheard_answered += 1
    redelivery = []
    for key in keys:
        loops = [r for r in rows if r.get("answer_key") == key and r.get("loop_reply")]
        if not loops:
            continue
        first = next((r for r in rows if r.get("answer_key") == key and is_answer_content(r.get("text") or "")
                      and not r.get("loop_reply")), None)
        if first is None:
            continue
        want = strip_lead(first.get("text") or "")
        landed = any(b.get("question_key") == key and any(
            t.get("speaker") == "candidate" and val.value_in(t.get("text", ""), want)
            and not any(" ".join(tokens(t.get("text", ""))).startswith(lead) for lead in _LEADS)
            for t in b.get("turns", [])) for b in ledger.get("boundaries", []) or [])
        if not landed:
            redelivery.append(key)

    # ── 4. guard escapes: a generated number that no card quote or delivered
    # recorded line carries ──
    allowed = {n for f in card.get("facts") or [] for ev in f.get("evidence") or [] for n in number_values(ev["quote"])}
    allowed |= {n for row in (card.get("answers") or {}).values() for p in row.get("points") or []
                for ev in p.get("evidence") or [] for n in number_values(ev["quote"])}
    allowed |= {n for r in rows if r.get("line_state") == "recorded" for n in number_values(r.get("text") or "")}
    escapes = [r.get("text") for r in rows if r.get("line_state") == "generated"
               and not number_values(r.get("text") or "") <= allowed]

    # ── 5. line states, fidelity inputs and confidence ──
    spoken = [r for r in rows if (r.get("text") or "").strip()]
    recorded_lines = [r for r in spoken if r.get("line_state") == "recorded"]
    generated_lines = [r for r in spoken if r.get("line_state") == "generated"]
    non_gate = [f for f in call.facts if not f.gate and f.text.strip()]
    played_ids = {i for r in recorded_lines for i in r.get("source_turn_ids", []) if i in facts and not facts[i].gate}
    played_any = {i for r in recorded_lines for i in r.get("source_turn_ids", []) if i in facts}
    with_head = sum(1 for j in journal if j.get("line_state") == "generated" and j.get("head_available"))
    placed = in_place(call, trace, table)
    share = len(generated_lines) / len(spoken) if spoken else 0.0
    cap = counters.get("cap")
    invalid = []
    if cap == "caller_generation_cap":
        invalid.append("caller_generation_cap")
    if escapes:
        invalid.append("caller_guard_escape")
    if summary.get("caller_cap_refused"):
        invalid.append("caller_cap_refused")
    if (card.get("verification") or {}).get("trust") == "low":
        invalid.append("card_low_trust")
    tier = "invalid" if invalid else "high" if share <= 0.10 else "medium" if share <= 0.25 else "low"
    # N6: a provider failure became a silent decline: lower confidence a tier.
    unavailable = int(((counters.get("guard_rejections") or {}).get("model_unavailable")) or 0)
    if unavailable and tier in {"high", "medium"}:
        tier = {"high": "medium", "medium": "low"}[tier]
    codes = set()
    for name, present in (("generated_lost", generated["lost"]), ("generated_wrong_owner", generated["wrong_owner"]),
                          ("generated_unpersisted", generated["unpersisted"]),
                          ("unjustified_not_needed", unjustified), ("bot_reask_after_answer", excess),
                          ("bot_repair_after_answer", repair_excess),
                          ("bot_sayback_unsupported", counters.get("bot_sayback_unsupported")),
                          ("bot_text_objective_mismatch", counters.get("bot_text_objective_mismatch")),
                          ("unheard_question_answered", unheard_answered),
                          ("presence_after_content", counters.get("presence_after_content")),
                          ("caller_exhausted_by_bot_loop", cap == "caller_exhausted_by_bot_loop"),
                          ("caller_lost_patience", counters.get("caller_lost_patience")),
                          ("answer_needed_redelivery", redelivery),
                          ("passed_with_missing_fact", missing or [r["source_turn_id"] for r in not_needed
                                                                   if r["reason"] == "passed_with_missing_fact"
                                                                   and not r["justified"]])):
        if present:
            codes.add(name)
    reasons: dict[str, int] = {}
    for row in not_needed:
        reasons[row["reason"]] = reasons.get(row["reason"], 0) + 1
    return {
        "failure_codes": sorted(codes),
        "generated_audit": generated,
        "not_needed": not_needed, "not_needed_by_reason": dict(sorted(reasons.items())),
        "unjustified_not_needed_turn_ids": sorted(unjustified),
        "bot_reask_after_answer": reask, "recorded_reasks": recorded_counts, "bot_reask_excess": excess,
        "bot_repair_after_answer": repair, "recorded_repairs": recorded_repairs, "bot_repair_excess": repair_excess,
        "model_unavailable": unavailable,
        "answer_needed_redelivery_keys": redelivery, "passed_with_missing_fact_turn_ids": sorted(set(missing)),
        "unheard_question_answered": unheard_answered,
        "guard_escapes": len(escapes),
        "line_states": {"recorded": len(recorded_lines), "generated": len(generated_lines),
                        "generated_by_kind": _count(r.get("generated_kind") for r in generated_lines),
                        "not_needed": len(not_needed), "silence": len(rows) - len(spoken)},
        "fidelity_inputs": {"non_gate_source_turns": len(non_gate), "recorded_played_non_gate": len(played_ids),
                            "recorded_played_all": len(played_any), "source_turns": len(call.facts),
                            "recorded_lines": len(recorded_lines), "generated_lines": len(generated_lines),
                            "generated_with_recorded_head": with_head,
                            "F_source": round(len(played_ids) / len(non_gate), 4) if non_gate else None,
                            # Review M-5: verbatim, unprefixed, at its own question.
                            "recorded_in_place_non_gate": placed["in_place"], "late_recorded": placed["late"],
                            "prefixed_recorded": placed["prefixed"],
                            "F_in_place": round(placed["in_place"] / len(non_gate), 4) if non_gate else None},
        "generated_share": round(share, 4), "confidence": tier, "invalid_causes": invalid,
    }


def in_place(call: Any, trace: list[dict], table: dict | None = None) -> dict:
    """Recorded source lines played verbatim, with no lead, at a turn where
    the bot was on their own question (review M-5). The same rule reads a
    recorded-mode trace and a responsive one, so the two pair fairly.

    A line is in place when the heard bot words before it name its own key,
    or name no key while the server cursor is on it; a split continuation is
    in place when the line before it was; an unowned line (the candidate's
    own question) is in place in the Q&A or epilogue."""
    facts = {f.turn_id: f for f in call.facts}
    plan_text = tuple((q.key, q.text) for q in call.questions)
    keys = tuple(q.key for q in call.questions)
    slots = persona.slot_keys(call)
    heard: list[str] = []
    placed, late, prefixed, last_ok = set(), 0, 0, False
    for row in trace:
        if row.get("kind") == "bot_line":
            if row.get("text"):
                heard.append(row["text"])
            continue
        if row.get("kind") != "candidate":
            continue
        bot, heard = " ".join(heard), []
        ids = [i for i in row.get("source_turn_ids", []) if i in facts and not facts[i].gate]
        if not str(row.get("provenance", "")).startswith("historical") or not ids:
            last_ok = False
            continue
        if row.get("decision_reason") == "late_addition":
            late += 1
            last_ok = False
            continue
        if row.get("prefix"):
            prefixed += 1
            last_ok = False
            continue
        server_key = row.get("server_key")
        intents, _ = val.classify(val.BotTurn(heard=bot, full=bot, phase=row.get("phase") or "screening",
                                              server_key=server_key, keys=keys, plan_text=plan_text),
                                  table or {}, slot_keys=slots)
        main = val.primary(intents) if bot.strip() else None
        ok = True
        for turn_id in ids:
            fact = facts[turn_id]
            owner = fact.question_key
            if fact.follows_candidate and not bot.strip():
                fits = last_ok
            elif owner is None:
                fits = server_key is None or main is None or main.key is None
            elif main is not None and main.key is not None:
                fits = main.key == owner
            else:
                fits = server_key == owner
            if fits:
                placed.add(turn_id)
            ok = ok and fits
        last_ok = ok
    non_gate = [f for f in call.facts if not f.gate and f.text.strip()]
    return {"in_place": len(placed), "late": late, "prefixed": prefixed, "non_gate": len(non_gate)}


def responsive_only_codes(responsive: list[dict], recorded: list[dict]) -> dict:
    """Review M-4 gate: on the deterministic OFF arm (unchanged bot) the
    responsive caller must raise NO failure code that recorded mode lacks for
    the same call and seed. Every such code is listed with its run."""
    from tools.m036_phone_simulator import _failure_codes
    base = {(r.get("source_id"), r.get("seed"), r.get("variant")): r for r in recorded}
    rows, codes, paired = [], {}, 0
    for r in responsive:
        if r.get("variant") != "off":
            continue
        other = base.get((r.get("source_id"), r.get("seed"), r.get("variant")))
        if other is None:
            continue
        paired += 1
        extra = sorted(_failure_codes(r) - _failure_codes(other))
        for code in extra:
            codes[code] = codes.get(code, 0) + 1
        if extra:
            rows.append({"source_id": str(r.get("source_id"))[:8], "seed": r.get("seed"), "codes": extra})
    status = "INSUFFICIENT" if not paired else "PASS" if not codes else "FAIL"
    return {"status": status, "paired_off_runs": paired, "codes": dict(sorted(codes.items())), "runs": rows,
            "rule": "deterministic OFF: no failure code that recorded mode lacks on the same call and seed"}


def _count(values) -> dict:
    out: dict = {}
    for v in values:
        out[str(v)] = out.get(str(v), 0) + 1
    return dict(sorted(out.items()))


def symptoms(call: Any, result: dict, table: dict | None = None) -> dict:
    """Caller-artefact symptoms, computable for EITHER caller mode from a
    stored result (recorded mode: offline only, never written by a run)."""
    trace = result.get("trace") or []
    plan_text = tuple((q.key, q.text) for q in call.questions)
    keys = tuple(q.key for q in call.questions)
    facts = {f.turn_id: f for f in call.facts}
    out = {"caller_repeat_loops": 0, "gate_line_repeats": 0, "confirm_turns": 0, "confirm_on_topic": 0,
           "presence_turns": 0, "presence_answered": 0, "off_question_recorded": 0, "decline_replies": 0,
           "candidate_lines": 0, "late_additions": 0}
    heard: list[str] = []
    previous: list[str] = []
    for row in trace:
        if row.get("kind") == "bot_line" and row.get("text"):
            heard.append(row["text"])
            continue
        if row.get("kind") != "candidate":
            continue
        text = row.get("text") or ""
        out["candidate_lines"] += 1
        bot = " ".join(heard)
        heard = []
        turn = val.BotTurn(heard=bot, full=bot, phase=row.get("phase") or "screening",
                           server_key=row.get("server_key"), keys=keys, plan_text=plan_text)
        intents, _ = val.classify(turn, table or {})
        main = val.primary(intents)
        norm = " ".join(tokens(text))
        if row.get("provenance") == "repeated_gate_evidence":
            out["gate_line_repeats"] += 1
        if norm and norm in previous[-2:] and not (main and main.kind in {"repair_request", "presence"}):
            out["caller_repeat_loops"] += 1
        if norm:
            previous.append(norm)
        if main and main.kind in {"confirm", "sayback"}:
            out["confirm_turns"] += 1
            if set(tokens(text)) & {"yes", "yeah", "right", "correct", "no", "not", "haan", "ji", "actually"}:
                out["confirm_on_topic"] += 1
        if main and main.kind == "presence":
            out["presence_turns"] += 1
            if set(tokens(text)) & {"yes", "here", "hear", "haan", "ji", "hello"}:
                out["presence_answered"] += 1
        if row.get("decision_reason") == "late_addition":
            # Review M-5: a recorded answer said out of order is still a
            # displaced line, reported beside the off-question count.
            out["late_additions"] += 1
        if (row.get("provenance", "").startswith("historical") and main and main.kind == "ask"
                and row.get("decision_reason") != "late_addition"):
            ids = [i for i in row.get("source_turn_ids", []) if i in facts]
            owners = {facts[i].question_key for i in ids if not facts[i].follows_candidate}
            if owners and main.key not in owners and not all(
                    is_pure_control_utterance(facts[i].text) for i in ids):
                out["off_question_recorded"] += 1
        if row.get("provenance") in {"declined_no_evidence"} or row.get("decision_reason", "").endswith(
                "no_card_fact"):
            out["decline_replies"] += 1
    audit = result.get("audit") or {}
    out["unconsumed"] = len(audit.get("unconsumed_turn_ids") or [])
    out["off_question_or_late"] = out["off_question_recorded"] + out["late_additions"]
    return out
