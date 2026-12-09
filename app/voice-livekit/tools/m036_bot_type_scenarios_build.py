"""Builds tools/m036_bot_type_scenarios/ (0169): simulator sources for the warm
and reactivation openers, plus a cold regression and a not-chosen baseline,
each with the ending it expects (``expect``, read by
tools/m036_interest_scenarios_check.py). Deterministic, no provider:

    python tools/m036_bot_type_scenarios_build.py

The plan is the one the interest-check scenarios use (read from
``tools/m036_interest_return_scenarios/ir-01-callback-leg-yes.json``, so this
builder needs no derive file and never touches those sources). The recorded bot
pitch is each type's FIXED fallback, as ``INTEREST_LINE`` is for the cold set.
``deterministic`` marks the scenarios whose decisions need no judge.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import phone_interest as pi  # noqa: E402
from tools import m036_code_first_scenarios_build as cf  # noqa: E402

HERE = Path(__file__).resolve().parent
OUT = HERE / "m036_bot_type_scenarios"
PLAN_SOURCE = HERE / "m036_interest_return_scenarios" / "ir-01-callback-leg-yes.json"
# Not "Sales ...": the simulator owns a candidate turn by word overlap with the plan
# questions, and "sales" + "role" + "were" in the reactivation pitch matched q2.
ROLE = "Program Advisor"
PITCH = {
    "cold": pi.interest_line_text(ROLE),
    "warm": pi.warm_pitch_text(ROLE),
    "reactivation": pi.reactivation_pitch_text(ROLE),
}
ANSWERED = "Sure, happy to help with that."
DENIAL_LINE = pi.warm_denial_text(ROLE)
DENIAL_CONSENT = "Yes, go ahead, though I never applied for anything."
CONSENT_REASK = "Sorry, I didn't quite catch that. Is it okay if we carry on with this recorded call?"

# name -> (bot_type, interest replies, question replies ({} = full answers, None = the call ends
#          at the opener), expect, deterministic, extras)
SCENARIOS: dict[str, tuple] = {
    "bt-01-warm-yes": ("warm", ["Yes, interested."], {},
                       {"ending": "questions", "decisions": ["interested"], "pitch": "warm",
                        "applied_only_in_pitch": True}, True, {}),
    "bt-02-warm-didnt-apply-then-yes": ("warm", ["I didn't apply for anything.", "Okay, sure."], {},
                                        {"ending": "questions", "decisions": ["denied_applying", "interested"],
                                         "pitch": "warm", "applied_only_in_pitch": True}, True,
                                        {"second_bot_line": DENIAL_LINE}),
    "bt-03-warm-didnt-apply-not-interested": ("warm", ["I never applied, not interested."], None,
                                              {"ending": "not_interested",
                                               "decisions": ["denied_applying", "not_interested"],
                                               "applied_only_in_pitch": True}, True, {}),
    "bt-04-warm-explicit-no": ("warm", ["No thanks, I've already joined somewhere."], None,
                               {"ending": "not_interested", "decisions": ["not_interested"]}, False, {}),
    "bt-05-warm-busy": ("warm", ["I'm driving, call me later."], None,
                        {"ending": "callback", "decisions": ["busy_callback"]}, False, {}),
    "bt-06-warm-unclear": ("warm", ["Hello?", "hmm"], {},
                           {"ending": "questions", "decisions": ["unclear_reask", "unclear_proceed"]}, True, {}),
    "bt-07-react-yes": ("reactivation", ["Yes, I'd like to be considered."], {},
                        {"ending": "questions", "decisions": ["interested"], "pitch": "reactivation",
                         "no_source_claim": True, "no_history_claim": True}, False, {}),
    "bt-08-react-plain-yes": ("reactivation", ["Haan ji."], {},
                              {"ending": "questions", "decisions": ["interested"], "pitch": "reactivation",
                               "no_source_claim": True, "no_history_claim": True}, True, {}),
    "bt-09-react-no": ("reactivation", ["Not interested anymore."], None,
                       {"ending": "not_interested", "decisions": ["not_interested"]}, True, {}),
    "bt-10-react-which-role": ("reactivation", ["Which role was that earlier?", "Okay, yes."], {},
                               {"ending": "questions", "decisions": ["question_answered", "interested"],
                                "no_history_claim": True, "no_source_claim": True}, False, {}),
    "bt-11-react-why-again": ("reactivation", ["Why are you calling me again?", "Fine, go ahead."], {},
                              {"ending": "questions", "decisions": ["question_answered", "interested"],
                               "no_history_claim": True, "no_source_claim": True}, False, {}),
    "bt-12-react-dont-remember": ("reactivation", ["I don't remember talking to you.", "Okay, fine."], {},
                                  {"ending": "questions", "decisions": ["interested"],
                                   "no_history_claim": True, "no_source_claim": True}, False, {}),
    "bt-13-react-busy": ("reactivation", ["Abhi busy hoon, baad mein."], None,
                         {"ending": "callback", "decisions": ["busy_callback"]}, False, {}),
    "bt-14-react-unclear": ("reactivation", ["Hello?", "hmm"], {},
                            {"ending": "questions", "decisions": ["unclear_reask", "unclear_proceed"]}, True, {}),
    "bt-15-react-bare-no": ("reactivation", ["No.", "The role isn't for me."], None,
                            {"ending": "not_interested", "decisions": ["clarifier", "not_interested"]}, False, {}),
    "bt-16-warm-callback-leg": ("warm", ["Yes, sure."], {},
                                {"ending": "questions", "decisions": ["interested"], "return_check": True}, True,
                                {"callback": True}),
    "bt-17-react-callback-leg": ("reactivation", ["Yes, sure."], {},
                                 {"ending": "questions", "decisions": ["interested"], "return_check": True}, True,
                                 {"callback": True}),
    "bt-18-warm-denial-at-consent": ("warm", ["Yes, sure."], {},
                                     {"ending": "questions", "decisions": ["warm_downgraded", "interested"],
                                      "pitch": "cold", "applied_only_in_pitch": True}, False,
                                     {"consent_reply": DENIAL_CONSENT, "consent_reask_reply": "Yes."}),
    "bt-19-not-chosen-baseline": (None, [], {}, {"ending": "questions", "no_opener": True}, True, {}),
    "bt-20-cold-regression": ("cold", ["Yes, sure."], {},
                              {"ending": "questions", "decisions": ["interested"], "pitch": "cold"}, True, {}),
}


def plan_rows() -> list[dict]:
    source = json.loads(PLAN_SOURCE.read_text(encoding="utf-8"))
    return source["plan"]["questions"]


def build_source(name: str, plan: list[dict]) -> dict:
    bot_type, interest, replies, expect, det, extra = SCENARIOS[name]
    gate = list(cf.GATE)
    if extra.get("consent_reply"):
        gate[3] = ("candidate", extra["consent_reply"])
    if extra.get("consent_reask_reply"):
        # Review round 2 (B3): the consent reader re-asks after the first reply and a
        # real caller then says a plain yes; the downgrade must still see the denial.
        gate += [("bot", CONSENT_REASK), ("candidate", extra["consent_reask_reply"])]
    turns = [{"speaker": s, "text": t, "gate": True} for s, t in gate]
    if bot_type is not None:
        first = pi.interest_return_text(ROLE) if extra.get("callback") else PITCH[
            "cold" if extra.get("consent_reply") else bot_type]
        turns.append({"speaker": "bot", "text": first, "gate": False})
        for index, text in enumerate(interest):
            if index:
                line = extra.get("second_bot_line") if index == 1 and extra.get("second_bot_line") else ANSWERED
                turns.append({"speaker": "bot", "text": line, "gate": False})
            turns.append({"speaker": "candidate", "text": text, "gate": False})
    if replies is not None:
        for row in plan:
            turns.append({"speaker": "bot", "text": row["text"], "gate": False})
            for index, text in enumerate(replies.get(row["key"], [cf.FULL[row["key"]]])):
                if index:
                    turns.append({"speaker": "bot", "text": "Got it, could you tell me a little more?", "gate": False})
                turns.append({"speaker": "candidate", "text": text, "gate": False})
    turns.append({"speaker": "bot", "text": "Thanks so much for your time, the team will review and get back to you.",
                  "gate": False})
    context: dict = {"role_title": ROLE}
    if bot_type == "cold":
        context["interest_check"] = True
    if bot_type is not None:
        context["bot_type"] = bot_type
    if extra.get("callback"):
        context["interest_callback_leg"] = True
    return {"session_id": name, "plan": {"source": "bot_type_scenario", "question_count": len(plan),
                                         "questions": plan},
            "turns": [{"i": i, **t} for i, t in enumerate(turns)], "progress": [],
            "worker_context": context,
            "expect": {**expect, "deterministic": det, "bot_type": bot_type}}


def main() -> None:
    plan = plan_rows()
    OUT.mkdir(exist_ok=True)
    for name in SCENARIOS:
        source = build_source(name, json.loads(json.dumps(plan)))
        (OUT / f"{name}.json").write_text(json.dumps(source, indent=1) + chr(10), encoding="utf-8", newline=chr(10))
    (OUT / "SOURCE_COUNT").write_text(f"{len(SCENARIOS)}" + chr(10), encoding="utf-8", newline=chr(10))
    print(f"{len(SCENARIOS)} bot-type scenarios in {OUT}")


if __name__ == "__main__":
    main()
