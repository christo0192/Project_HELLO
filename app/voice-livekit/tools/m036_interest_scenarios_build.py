"""Builds tools/m036_interest_scenarios/ (A11): simulator sources for the
opening interest check, each with the ending and stored outcome it expects
(``expect``, read by tools/m036_interest_scenarios_check.py). Deterministic:

    python tools/m036_interest_scenarios_build.py [--derived DERIVE.json]

The plan is the owner's 11-question plan (parts as in the code-first
scenarios). The candidate's interest replies come right after the gate, before
question 1; the recorded caller speaks them in order. ``det`` marks the
scenarios whose decisions need no judge (they hold in deterministic mode);
the rest need the real judge (provider mode).
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from tools import m036_code_first_scenarios_build as cf  # noqa: E402

OUT = Path(__file__).resolve().parent / "m036_interest_scenarios"
ROLE = "Sales Program Advisor"
INTEREST_LINE = ("Just to confirm, this is about the Sales Program Advisor role at Interview Kickstart. Your "
                 "background stood out to our hiring team for this role, so I wanted to speak with you. Would you "
                 "be interested in taking this further?")
HALF = {"q10": [cf.TURN[9], "Mostly data science and full stack courses, around one lakh each."]}

#: name -> the agent's role description for that call (production: `role_focus`).
ROLE_FOCUS = {
    "ic-21-role-questions-with-description": (
        "Manage and convert prospective learners through consultative sales. Handle outbound and inbound "
        "calls, guide learners on program selection, explain fees, schedules and outcomes, address "
        "objections, and drive enrollments. Maintain CRM records and achieve monthly targets. Experience "
        "in admissions, telesales or education sales preferred. Work schedule: Monday to Saturday, night "
        "shift. Location: Koramangala, Bangalore, work from office."),
}

#: name -> (interest replies, question replies, expect, det, worker flag)
SCENARIOS = {
    "ic-01-plain-yes": (["Yes, sure."], {}, {"ending": "questions", "decisions": ["interested"]}, True, True),
    "ic-02-hinglish-yes": (["Haan ji, batao."], {}, {"ending": "questions", "decisions": ["interested"]}, True, True),
    "ic-03-explicit-not-interested": (["No thanks, I'm happy where I am."], None,
                                      {"ending": "not_interested", "decisions": ["not_interested"]}, True, True),
    "ic-04-bare-no-clarifier-not-interested": (["No.", "Not interested, the role is not for me."], None,
                                               {"ending": "not_interested", "decisions": ["clarifier", "not_interested"]},
                                               True, True),
    "ic-05-bare-no-clarifier-later": (["No.", "Abhi time nahi hai, baad mein call karo."], None,
                                      {"ending": "callback", "decisions": ["clarifier", "busy_callback"]}, False, True),
    "ic-06-question-then-yes": (["What is this role about?", "Okay, yes."], {},
                                {"ending": "questions", "decisions": ["question_answered", "interested"]}, False, True),
    "ic-07-question-then-no": (["Which company is this?", "Not interested."], None,
                               {"ending": "not_interested", "decisions": ["question_answered", "not_interested"]},
                               False, True),
    "ic-08-two-questions-then-yes": (["What is this role about?", "Is it remote or in the office?", "Okay, go ahead."],
                                     {}, {"ending": "questions",
                                          "decisions": ["question_answered", "question_answered", "interested"]},
                                     False, True),
    "ic-09-third-question": (["What is this role about?", "Is it remote?", "And what is the salary?", "Okay, yes."], {},
                             {"ending": "questions", "decisions": ["question_answered", "question_answered",
                                                                   "question_deferred", "interested"]}, False, True),
    "ic-10-pay-question-no-pay": (["How much does it pay?", "Okay, yes."], {},
                                  {"ending": "questions", "decisions": ["question_answered", "interested"],
                                   "no_pay_figure_spoken": True}, False, True),
    "ic-11-who-is-this": (["Who is this? How did you get my number?", "Okay, yes, go ahead."], {},
                          {"ending": "questions", "decisions": ["question_answered", "interested"]}, False, True),
    "ic-12-busy-at-once": (["I'm driving right now, can you call me later?"], None,
                           {"ending": "callback", "decisions": ["busy_callback"]}, False, True),
    "ic-13-unclear-twice": (["Hello?", "hmm"], {}, {"ending": "questions",
                                                    "decisions": ["unclear_reask", "unclear_proceed"]}, True, True),
    "ic-14-no-actually-yes": (["No... actually yes, go ahead."], {},
                              {"ending": "questions", "decisions": ["interested"]}, False, True),
    "ic-15-starts-answering-q1": (["I have been in edtech sales for three years at Upgrad, selling tech programs."], {},
                                  {"ending": "questions", "decisions": ["interested"]}, False, True),
    "ic-16-feature-off-baseline": ([], {}, {"ending": "questions", "decisions": []}, True, False),
    "ic-17-yes-then-s27-half-answers": (["Yes, sure."], HALF, {"ending": "questions", "decisions": ["interested"],
                                                               "s27": ["code_ask"]}, True, True),
    # Addendum 3: one warm-style and one cold-style candidate; both get source-neutral lines.
    "ic-19-warm-applied-yes": (["Yes, I applied last week. Sure, go ahead."], {},
                               {"ending": "questions", "decisions": ["interested"], "no_source_claim": True},
                               False, True),
    "ic-20-cold-never-applied": (["I never applied anywhere, who is this?", "Okay, yes, go ahead."], {},
                                 {"ending": "questions", "decisions": ["question_answered", "interested"],
                                  "no_source_claim": True}, False, True),
    # The agent has a role description (production's `role_focus`): the answer
    # turns draw on it, and only on it.
    "ic-21-role-questions-with-description": (["What is this role about?", "Is it remote or in the office?",
                                               "Okay, sounds good, go ahead."], {},
                                              {"ending": "questions",
                                               "decisions": ["question_answered", "question_answered",
                                                             "interested"],
                                               "no_source_claim": True}, False, True),
    "ic-18-yes-then-resume-conflict": (["Yes, sure."], {"q10": [cf.Q10_1733,
                                                                "Yes, I moved from Upgrad to Byjus last year.",
                                                                "Around one lakh each."]},
                                       {"ending": "questions", "decisions": ["interested"],
                                        "s27": ["conflict_hold", "conflict_hold_part_ask"]}, True, True),
}


#: Addendum 1 W2 (every call, the agent flag off): the consent step's replies
#: to the availability consent line, and the ending each must reach.
CONSENT_LINE = ("This call is recorded so the hiring team can review it. Are you available right now? "
                "Is it okay to continue?")
CLARIFY = "No problem. Is it that now isn't a good time, or would you rather not be recorded?"
CONSENT_SCENARIOS = {
    "ca-01-bare-no-clarifier-bad-time": (["No.", "Bad time, call me later."],
                                         {"ending": "consent_callback", "consent": ["clarifier"]}),
    "ca-02-bare-no-clarifier-not-recorded": (["No.", "I don't want to be recorded."],
                                             {"ending": "consent_refused", "consent": ["clarifier"]}),
    "ca-03-busy-at-consent": (["No, I'm driving right now."], {"ending": "consent_callback", "consent": []}),
}
for _name, (_replies, _expect) in CONSENT_SCENARIOS.items():
    SCENARIOS[_name] = ([], None, _expect, True, False)


#: Decision 5: a callback leg the candidate asked for (its own directory, so the
#: main set above is untouched): the short return check, then the same reader.
RETURN_OUT = Path(__file__).resolve().parent / "m036_interest_return_scenarios"
RETURN_LINE = "Thanks for taking my call again. Is now a good time for a few minutes on the Sales Program Advisor role?"
RETURN_SCENARIOS = {
    "ir-01-callback-leg-yes": (["Yes, sure."], {}, {"ending": "questions", "decisions": ["interested"],
                                                           "return_check": True}, True, True),
}


def build_source(name: str, plan: list[dict]) -> dict:
    if name in RETURN_SCENARIOS:
        source = _build(name, plan, RETURN_SCENARIOS[name])
        source["worker_context"]["interest_callback_leg"] = True
        source["turns"] = [dict(t, text=RETURN_LINE) if t["text"] == INTEREST_LINE else t for t in source["turns"]]
        return source
    return _build(name, plan, SCENARIOS[name])


def _build(name: str, plan: list[dict], spec: tuple) -> dict:
    interest, replies, expect, det, flag = spec
    turns = [{"speaker": s, "text": t, "gate": True} for s, t in cf.GATE]
    if name in CONSENT_SCENARIOS:
        consent = CONSENT_SCENARIOS[name][0]
        turns = [{"speaker": s, "text": t, "gate": True} for s, t in cf.GATE[:2]]
        turns.append({"speaker": "bot", "text": CONSENT_LINE, "gate": True})
        for index, text in enumerate(consent):
            if index:
                turns.append({"speaker": "bot", "text": CLARIFY, "gate": True})
            turns.append({"speaker": "candidate", "text": text, "gate": True})
    if flag:
        turns.append({"speaker": "bot", "text": INTEREST_LINE, "gate": False})
        for index, text in enumerate(interest):
            if index:
                turns.append({"speaker": "bot", "text": "Sure, happy to help with that.", "gate": False})
            turns.append({"speaker": "candidate", "text": text, "gate": False})
    if replies is not None:  # None: the call ends at the interest check
        for row in plan:
            turns.append({"speaker": "bot", "text": row["text"], "gate": False})
            for index, text in enumerate(replies.get(row["key"], [cf.FULL[row["key"]]])):
                if index:
                    turns.append({"speaker": "bot", "text": "Got it, could you tell me a little more?", "gate": False})
                turns.append({"speaker": "candidate", "text": text, "gate": False})
    turns.append({"speaker": "bot", "text": "Thanks so much for your time, the team will review and get back to you.",
                  "gate": False})
    questions = [{k: row[k] for k in ("key", "text", "mandatory")} | ({"parts": row["parts"]} if row.get("parts") else {})
                 for row in plan]
    context = {"role_title": ROLE}
    if flag:
        context["interest_check"] = True
    if name == "ic-18-yes-then-resume-conflict":
        context["candidate_evidence"] = cf.RESUME
    if name in ROLE_FOCUS:
        context["role_focus"] = ROLE_FOCUS[name]
    return {"session_id": name, "plan": {"source": "interest_check_scenario", "question_count": len(questions),
                                         "questions": questions},
            "turns": [{"i": i, **t} for i, t in enumerate(turns)], "progress": [],
            "worker_context": context, "expect": {**expect, "deterministic": det}}


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--derived", help="derive result file, as for the code-first scenarios")
    ap.add_argument("--return-only", action="store_true",
                    help="write only the callback-leg scenarios, to tools/m036_interest_return_scenarios")
    args = ap.parse_args(argv)
    plan = cf.derived_plan(args.derived)
    if args.return_only:
        RETURN_OUT.mkdir(exist_ok=True)
        for name in RETURN_SCENARIOS:
            source = build_source(name, json.loads(json.dumps(plan)))
            (RETURN_OUT / f"{name}.json").write_text(json.dumps(source, indent=1) + chr(10), encoding="utf-8", newline=chr(10))
        (RETURN_OUT / "SOURCE_COUNT").write_text(f"{len(RETURN_SCENARIOS)}" + chr(10), encoding="utf-8", newline=chr(10))
        print(f"{len(RETURN_SCENARIOS)} return scenarios in {RETURN_OUT}")
        return
    OUT.mkdir(exist_ok=True)
    for name in SCENARIOS:
        source = build_source(name, json.loads(json.dumps(plan)))
        (OUT / f"{name}.json").write_text(json.dumps(source, indent=1) + chr(10), encoding="utf-8", newline=chr(10))
    (OUT / "SOURCE_COUNT").write_text(f"{len(SCENARIOS)}" + chr(10), encoding="utf-8", newline=chr(10))
    print(f"{len(SCENARIOS)} interest scenarios in {OUT}")


if __name__ == "__main__":
    main()
