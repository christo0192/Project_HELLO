"""M036 S27 K3: the code reader against the reviewed detectors, code only.

    python tools/m036_part_rules_agreement.py --source-dir /data/inputs/calls

For every candidate answer turn of the recorded calls whose question resolves
to a reviewed multi-part wording (``resolve_question_spec``), runs BOTH the
reviewed evaluator (``evaluate_slots``, over the answer's fragments so far)
and the code reader (``phone_part_rules.read_parts`` with the parts and hints
of ``tools/m036_part_rules_reviewed.json``), and prints AGGREGATE counts only.
Transcript text is never printed. Every wrong-M proxy (the reviewed evaluator
says ANSWERED or NOT APPLICABLE, the code says M) is listed by call id, question key and slot.
No key, no network, no provider.
"""

from __future__ import annotations

import argparse
import itertools
import json
import sys
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

import phone  # noqa: E402
import phone_auto_parts as ap  # noqa: E402
import phone_part_gates as gates  # noqa: E402
import phone_part_rules as rules  # noqa: E402
import phone_question_slots as slots  # noqa: E402
from tools.m036_phone_simulator import _load_json, parse_source  # noqa: E402

FIXTURE = HERE / "m036_part_rules_reviewed.json"
_REVIEWED = {slots.ANSWERED: rules.GIVEN, slots.DEFINITELY_MISSING: rules.MISSING,
             slots.NOT_APPLICABLE: rules.NOT_NEEDED}


def load_fixture(path: Path = FIXTURE) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))["specs"]


def code_parts(question_text: str, entries: list):
    """(parts, hints, slots) through the worker's gates, or None. A part may
    list alternative ``labels`` for the wordings of one spec; the first set
    that passes the gates is used."""
    options = [e.get("labels") or [e["label"]] for e in entries]
    for labels in itertools.product(*options):
        raw = [{**{k: v for k, v in e.items() if k not in ("hints", "slot", "labels")}, "label": label}
               for e, label in zip(entries, labels)]
        ok, parts = gates.validate_parts(question_text, raw)
        if ok:
            return parts, [e.get("hints") for e in entries], [e["slot"] for e in entries]
    return None


def reaches_s27(question_text: str, text: str) -> bool:
    """Review V5: the deterministic gates the coordinator applies before the
    S27 decision: a routed turn (question back, clarification, hesitation,
    callback, connectivity) or a repeat / presence request never reaches it,
    and neither does a turn ``advance_without_reading`` passes on its turn
    dimensions (not an answer, a decline, a clarification, an unfinished or
    cannot-answer reply)."""
    if phone.candidate_turn_route(text) is not None or phone.phone_repeat_presence_kind(text) is not None:
        return False
    kind = "compensation" if phone.phone_is_compensation_objective(question_text) else None
    dims = phone.phone_turn_dimensions(question_text, kind, text)
    return not ap.advance_without_reading(text, dims)


def compare(calls, fixture: dict) -> dict:
    counts: Counter = Counter()
    by_slot: dict[str, Counter] = {}
    wrong_m: list[tuple[str, str, str]] = []
    wrong_m_filtered: list[tuple[str, str, str]] = []
    for call in calls:
        texts = {q.key: q.text for q in call.questions}
        fragments: dict[str, list[str]] = {}
        held: dict[str, list[str]] = {}
        decided: set[str] = set()
        for fact in call.facts:
            if fact.question_key is None or fact.question_key not in texts:
                continue
            resolved = slots.resolve_question_spec(texts[fact.question_key])
            if resolved is None or resolved[0].spec_id not in fixture:
                continue
            spec_id = resolved[0].spec_id
            built = code_parts(texts[fact.question_key], fixture[spec_id])
            if built is None:
                counts["gate_failures"] += 1
                continue
            parts, hints, slot_ids = built
            fragments.setdefault(fact.question_key, []).append(fact.text)
            reviewed = slots.evaluate_slots(resolved, fragments[fact.question_key])
            eligible = reaches_s27(texts[fact.question_key], fact.text)
            # In the live bot the FIRST turn that reaches the S27 decision
            # settles the key (it commits, or asks once and the reply to that
            # ask is accepted unread): later turns of the recorded call never
            # meet S27 again, so only that first decision counts after the filter.
            decision_turn = eligible and fact.question_key not in decided
            stays_open = (phone.candidate_turn_route(fact.text) is not None
                          or phone.phone_repeat_presence_kind(fact.text) is not None)
            if eligible or not stays_open:
                # A turn S27 decides settles the key; so does a turn the
                # inherited path advances on without S27 (only a routed turn,
                # a question back or a repeat request, leaves the key open).
                decided.add(fact.question_key)
            # D2 as the coordinator applies it: earlier turns count as held
            # words only if they reached the answer path or were a question
            # back, and the code reader finds a given part in them.
            words = " ".join(held.get(fact.question_key, []) + [fact.text])
            code = rules.read_parts(texts[fact.question_key], parts, hints, words)
            routed = phone.candidate_turn_route(fact.text) in ("candidate_question", "role_clarification")
            if (eligible or routed) and rules.GIVEN in rules.read_parts(
                    texts[fact.question_key], parts, hints, fact.text):
                held.setdefault(fact.question_key, []).append(fact.text)
            counts["turns"] += 1
            counts["turns_reaching_s27"] += int(eligible)
            turn_agrees = True
            for slot_id, letter in zip(slot_ids, code):
                c = by_slot.setdefault(f"{spec_id}.{slot_id}", Counter())
                c["parts"] += 1
                want = _REVIEWED.get(reviewed[slot_id].status)
                if letter == rules.UNSURE:
                    c["code_unsure"] += 1
                if want is None:
                    c["reviewed_uncertain"] += 1
                    continue
                if letter == want:
                    c["agree"] += 1
                    continue
                turn_agrees = False
                if want in (rules.GIVEN, rules.NOT_NEEDED) and letter == rules.MISSING:
                    c["wrong_m_proxy"] += 1
                    wrong_m.append((call.source_id, fact.question_key, slot_id))
                    if decision_turn:
                        wrong_m_filtered.append((call.source_id, fact.question_key, slot_id))
                elif want == rules.MISSING and letter == rules.GIVEN:
                    c["reviewed_missing_code_g"] += 1
                elif letter != rules.UNSURE:
                    c["other_disagree"] += 1
            counts["turns_all_agree"] += int(turn_agrees)
    total: Counter = Counter()
    for c in by_slot.values():
        total.update(c)
    return {"counts": counts, "by_slot": by_slot, "total": total, "wrong_m": wrong_m,
            "wrong_m_filtered": wrong_m_filtered}


def load_calls(source_dir: str):
    paths = sorted(Path(source_dir).glob("*.json"), key=lambda p: p.name)
    return [parse_source(*_load_json(p)) for p in paths]


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--source-dir", default="/data/inputs/calls")
    ap.add_argument("--fixture", default=str(FIXTURE))
    ap.add_argument("--json-out", help="also write the aggregate counts (no text) to this file")
    args = ap.parse_args(argv)
    calls = load_calls(args.source_dir)
    result = compare(calls, load_fixture(Path(args.fixture)))
    counts, total = result["counts"], result["total"]
    print(f"calls {len(calls)}  answer turns {counts['turns']}  turns where every decided part agrees "
          f"{counts['turns_all_agree']}  gate failures {counts['gate_failures']}")
    cols = ("parts", "agree", "wrong_m_proxy", "reviewed_missing_code_g", "code_unsure", "reviewed_uncertain",
            "other_disagree")
    print("slot".ljust(34) + " ".join(c[:12].rjust(12) for c in cols))
    for name, c in sorted(result["by_slot"].items()) + [("ALL", total)]:
        print(name.ljust(34) + " ".join(str(c[k]).rjust(12) for k in cols))
    print(f"wrong-M proxy instances: {len(result['wrong_m'])} before the coordinator's non-answer filter, "
          f"{len(result['wrong_m_filtered'])} on the S27 decision turn after it "
          f"(turns reaching S27: {counts['turns_reaching_s27']})")
    for source_id, key, slot_id in result["wrong_m"]:
        kept = (source_id, key, slot_id) in result["wrong_m_filtered"]
        print(f"  {source_id} {key} {slot_id} {'S27 DECISION TURN' if kept else 'filtered'}")
    if args.json_out:
        Path(args.json_out).write_text(json.dumps({
            "calls": len(calls), "counts": dict(counts), "total": dict(total),
            "by_slot": {k: dict(v) for k, v in result["by_slot"].items()},
            "wrong_m": [list(w) for w in result["wrong_m"]],
            "wrong_m_filtered": [list(w) for w in result["wrong_m_filtered"]]}, indent=1), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
