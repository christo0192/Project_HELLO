"""Builds tools/m036_code_first_scenarios/ (review V4, K9): simulator sources
for the S27 code-first paid check. Each source is the owner's 11-question plan
(qp3 parts and hints from tests/fixtures/m036_call_1207_auto_parts.json) with a
recorded-caller script (the candidate's words are fixed; the interviewer is
the real model in provider mode). Deterministic, no network:

    python tools/m036_code_first_scenarios_build.py [--derived DERIVE.json]

``--derived`` (paid check P7): every plan question found ``ready`` in run 1
of the derive file takes the DERIVED parts and hints, through the worker's
gates (model unit lists are dropped), exactly as the API would serve them.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import phone_part_gates as gates  # noqa: E402

HERE = Path(__file__).resolve().parent
FIXTURE = HERE.parent / "tests" / "fixtures" / "m036_call_1207_auto_parts.json"
OUT = HERE / "m036_code_first_scenarios"

GATE = (
    ("bot", "Hi, this is Simran calling about the Sales Program Advisor role at the company. Am I speaking to Asha?"),
    ("candidate", "Yes, speaking."),
    ("bot", "This call is recorded and screened by an AI interviewer. Is that okay to continue?"),
    ("candidate", "Yes, go ahead."),
)
FULL = {
    "q1": "I have three years in edtech sales; most recently I was an academic counsellor at Upgrad selling tech programs.",
    "q10": "Yes, I sold data science and full stack courses, the average ticket was around one lakh twenty thousand.",
    "q2": "My target was 12 enrolments a month and I usually closed around 14.",
    "q3": "About three hours of talk time a day, from roughly 120 calls.",
    "q11": "I won the best seller award twice in 2024 and was promoted to team lead.",
    "q4": "Yes, I did night shifts for two years at my last job, and Koramangala is fine for me.",
    "q9": "Yes, I live in HSR Layout.",
    "q5": "Two years at my first company and one year at Upgrad; I moved both times for growth.",
    "q6": "My current fixed CTC is four lakh per year.",
    "q7": "Around six lakh, and I am open to negotiating that.",
    "q8": "My notice period is thirty days, and I can try to join earlier.",
}
TURN = {row["turn"]: row["text"] for row in json.loads(FIXTURE.read_text(encoding="utf-8"))["candidate_turns"]}
#: The 8 December 17:33 q10 reply, with a current-work employer claim that the
#: résumé (Upgrad) contradicts, so the deterministic detector raises the probe.
Q10_1733 = ("um, yes, I currently sell edtech and technical tech background programs like full stack and front end "
            "and back end engineering programs at Byjus. Yeah.")
RESUME = {"experience_years": 3, "recent_role": {"title": "Academic Counsellor", "employer": "Upgrad"}}

SCENARIOS = {
    "s27-cf-1-dec07-half-answers": ({
        "q1": [TURN[5]],
        "q10": [TURN[9], "Mostly data science and full stack courses, around one lakh each."],
        "q2": [TURN[13], "My monthly target was ten enrolments and I usually hit twelve."],
        "q3": [TURN[17], "Around eighty calls a day."],
    }, None),
    "s27-cf-2-dec08-1733-conflict": ({
        "q10": [Q10_1733, "Yes, I moved from Upgrad to Byjus last year and sell their tech programs now.",
                "Around one lakh each."],
        "q2": ["uh Yeah, so I got around uh 20K dollars as a sales target.", "I achieved about eighteen K."],
        "q3": ["My average talk time is uh around 20 to 30 minutes.", "Around eighty calls a day."],
    }, {"candidate_evidence": RESUME}),
    "s27-cf-3-complete": ({}, None),
    "s27-cf-4-night-shift-yes-only": ({
        "q4": ["Yes.", "Koramangala is fine for me."],
    }, None),
}


def _norm(text: str) -> str:
    return " ".join(str(text).lower().split())


def derived_plan(derived_path=None) -> list:
    """The fixture plan, with each question's parts replaced by the derived
    run-1 parts when the derive file has them ``ready`` (gated as served)."""
    plan = json.loads(FIXTURE.read_text(encoding="utf-8"))["plan"]
    if not derived_path:
        return plan
    derived = {}
    for entry in json.loads(Path(derived_path).read_text(encoding="utf-8"))["questions"]:
        if entry.get("statuses") and entry["statuses"][0] == "ready" and entry.get("parts_per_run"):
            derived[_norm(entry["question"])] = entry["parts_per_run"][0]
    for row in plan:
        raw = derived.get(_norm(row["text"]))
        if raw is None:
            continue
        ok, parts = gates.validate_parts(row["text"], raw)
        if not ok or len(parts) < 2:
            continue
        row["parts"] = {"v": gates.VERSION, "items": [
            {"label": p.label, "kind": p.kind,
             **({"when": {"part": p.when_part, "answer": p.when_answer}} if p.when_part else {}),
             **({"hints": p.hints} if p.hints else {})} for p in parts]}
        row["parts_source"] = "derived"
    return plan


def build_source(name: str, replies: dict, context, plan=None) -> dict:
    plan = plan if plan is not None else derived_plan(None)
    questions = [{k: row[k] for k in ("key", "text", "mandatory")} | ({"parts": row["parts"]} if row.get("parts") else {})
                 for row in plan]
    turns = [{"speaker": s, "text": t, "gate": True} for s, t in GATE]
    for row in questions:
        turns.append({"speaker": "bot", "text": row["text"], "gate": False})
        for index, text in enumerate(replies.get(row["key"], [FULL[row["key"]]])):
            if index:
                # The recorded caller speaks a later line only after a bot line
                # (back-to-back candidate lines are replayed as one split answer).
                turns.append({"speaker": "bot", "text": "Got it, could you tell me a little more?", "gate": False})
            turns.append({"speaker": "candidate", "text": text, "gate": False})
    turns.append({"speaker": "bot", "text": "Thanks so much for your time, the team will review and get back to you.",
                  "gate": False})
    source = {"session_id": name, "plan": {"source": "s27_code_first_scenario", "question_count": len(questions),
                                           "questions": questions},
              "turns": [{"i": i, **t} for i, t in enumerate(turns)], "progress": []}
    if context:
        source["worker_context"] = context
    source["parts_source"] = {"derived": [row["key"] for row in plan if row.get("parts_source") == "derived"]}
    return source


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--derived", help="derive result file (tools/m036_auto_parts_eval.py derive --out)")
    args = ap.parse_args(argv)
    plan = derived_plan(args.derived)
    OUT.mkdir(exist_ok=True)
    for name, (replies, context) in SCENARIOS.items():
        source = build_source(name, replies, context, json.loads(json.dumps(plan)))
        (OUT / f"{name}.json").write_text(json.dumps(source, indent=1) + chr(10), encoding="utf-8", newline=chr(10))
    (OUT / "SOURCE_COUNT").write_text(f"{len(SCENARIOS)}" + chr(10), encoding="utf-8", newline=chr(10))
    print(f"{len(SCENARIOS)} scenario sources in {OUT}")


if __name__ == "__main__":
    main()
