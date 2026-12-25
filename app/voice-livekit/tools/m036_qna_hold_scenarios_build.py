"""Builds tools/m036_qna_hold_scenarios/ (M061, S28 PHONE_CANDIDATE_QNA_HOLD):
simulator sources where the candidate keeps asking questions, each with the
outcome it expects (``expect``, read by tools/m036_qna_hold_scenarios_check.py).
Deterministic:

    python tools/m036_qna_hold_scenarios_build.py

Invented role, company and answers (no real candidate, name or number). The
plan is three short questions; the agent runs the interest check (cold bot),
as on the owner's call of 2026-12-24. The recorded caller speaks the candidate
turns in order; bot turns in the source are placeholders (the real bot speaks
its own lines) except the plan questions, which give each candidate turn its
owner question. A bot placeholder holding ``[interrupted question]`` makes the
NEXT candidate turn a barge-in over the bot's next line (scenario h).
``det`` marks the scenarios whose decisions need no judge (deterministic mode
can judge them); the rest need the real judge (provider mode).
"""

from __future__ import annotations

import json
from pathlib import Path

OUT = Path(__file__).resolve().parent / "m036_qna_hold_scenarios"
ROLE = "Guest Support Associate"
GATE = (("bot", "Hi, this is Christy calling from the hiring team. Am I speaking with the candidate?"),
        ("candidate", "Yes, speaking."),
        ("bot", "This call is recorded so the hiring team can review it. Are you available right now? "
                "Is it okay to continue?"),
        ("candidate", "Yes, that's fine."))
INTEREST_LINE = (f"Just to confirm, this is about the {ROLE} role. Your background stood out to our hiring team "
                 "for this role, so I wanted to speak with you. Would you be interested in taking this further?")
PLACEHOLDER = "Sure, happy to help with that."
BARGE = PLACEHOLDER + " [interrupted question]"
PLAN = [
    {"key": "q1", "text": "Can you tell me about your current job and the tools you use every day?", "mandatory": True},
    {"key": "q2", "text": "What is your notice period at the moment?", "mandatory": True},
    {"key": "q3", "text": "Are you comfortable working rotational shifts from the office?", "mandatory": True},
]
A1 = "I work in customer support at a travel booking company, mostly on Zendesk and Excel, for about two years."
FULL = {"q1": A1, "q2": "My notice period is thirty days.", "q3": "Yes, rotational shifts from the office are fine."}
YES = ["Yes, sure."]
TAG_J1 = ("So right now I work at a travel booking company in the support team, and most days I am on calls with "
          "customers who need to change a trip, right? Last week one of our customers had a booking that showed "
          "the wrong date, so he could not check in, and I stayed with him until the hotel fixed it.")
TAG_J2 = ("And for tools, every day I use Zendesk for the tickets and Excel for my daily report, you know? Like "
          "when a ticket stays open too long, what is the next step I can take for the customer, right? I look "
          "at it in Zendesk first and then I update the sheet so my lead can see it.")

#: name -> (interest replies, {key: candidate turns} (None = the call ends there), expect)
#: expect keys (all optional), read by the checker on the ON arm:
#:   hold      qna-hold categories that must be logged (``phone_candidate_qna_hold:<c>``), at least once each
#:   forbid    qna-hold categories that must NOT be logged
#:   interest  ``phone_interest:<c>`` categories that must be logged / ``interest_forbid`` must not be
#:   held      the key held (a plan key or "__interest__")
#:   answer    [key, text]: the text is in that key's committed boundary and the disposition is not "nonanswer"
#:   reask_after   candidate text (its LAST occurrence): the next bot line asks the held plan question again
#:   no_reask_after candidate text: no later bot line asks the held plan question again
#:   no_reask_next  candidate text: the very next bot line does not ask the held plan question
#:   no_check_line  the hold check line is never spoken
#:   no_clarifier_spoken  no spoken line is the "bad time or not for you" clarifier
#:   q1_not_filed   no boundary is committed for q1 (the call stopped there)
#:   barge     candidate text that must be spoken while the bot is speaking (else the run is INVALID)
#:   ending    "completed" | "callback" | "opt_out"
#:   det       judged in deterministic mode too
SCENARIOS = {
    # (a) the owner's call shape: 2 questions at the interest check, 3 on Q1,
    # then "okay go ahead" and a real answer.
    "qh-a-owner-call-shape": (
        ["What is this role about?", "Is it work from home or office?", "Okay, go ahead.", "Yes, I'm interested."],
        {"q1": ["Before that, what are the shift timings?", "And is there a training period?",
                "What about the salary range?", "Okay, go ahead.", A1]},
        {"hold": ["enter", "round", "exit_go_ahead"], "held": "q1", "answer": ["q1", A1],
         "reask_after": "Okay, go ahead.", "ending": "completed",
         "interest_forbid": ["clarifier", "not_interested"], "det": True}),
    # (b) one question, then the answer: today's turn, no hold.
    "qh-b-one-question-then-answer": (
        YES, {"q1": ["What are the shift timings?", A1]},
        {"forbid": ["enter", "round", "enter_more", "enter_more_question", "check_again"], "held": "q1",
         "answer": ["q1", A1], "ending": "completed", "no_check_line": True, "det": True}),
    # (c) "no, I haven't finished my questions" right after the bot went back to Q1.
    "qh-c-not-finished-questions": (
        YES, {"q1": ["What are the shift timings?", "No, I haven't finished my questions yet.",
                     "Is there a joining bonus?", "Okay, carry on.", A1]},
        {"hold": ["enter_more", "round", "exit_go_ahead"], "held": "q1", "answer": ["q1", A1],
         "reask_after": "Okay, carry on.", "ending": "completed", "det": True}),
    # (d) in hold, the candidate starts answering the waiting question: credited.
    "qh-d-answers-in-hold": (
        YES, {"q1": ["What are the shift timings?", "Is it work from home or office?", A1]},
        {"hold": ["enter", "exit_other"], "forbid": ["exit_go_ahead"], "held": "q1", "answer": ["q1", A1],
         "no_reask_after": A1, "ending": "completed", "det": True}),
    # (e) a bare "yes" in hold is a go-ahead: Q1 again, then the answer.
    "qh-e-bare-yes-in-hold": (
        YES, {"q1": ["What are the shift timings?", "Is it work from home or office?", "Yes.", A1]},
        {"hold": ["enter", "exit_go_ahead"], "held": "q1", "answer": ["q1", A1],
         "reask_after": "Yes.", "ending": "completed", "det": True}),
    # (f) interest phase: two questions, then a bare no / nahi / that's all:
    # the interest ask again, never the clarifier or the outro.
    "qh-f1-interest-no": (
        ["What is this role about?", "Is it work from home or office?", "No.", "Yes, I'm interested."], {},
        {"hold": ["enter", "exit_go_ahead"], "held": "__interest__", "interest": ["qna_hold_resume"],
         "interest_forbid": ["clarifier", "not_interested"], "no_clarifier_spoken": True,
         "ending": "completed", "det": True}),
    "qh-f2-interest-nahi": (
        ["What is this role about?", "Is it work from home or office?", "Nahi.", "Haan ji, interested."], {},
        {"hold": ["enter", "exit_go_ahead"], "held": "__interest__", "interest": ["qna_hold_resume"],
         "interest_forbid": ["clarifier", "not_interested"], "no_clarifier_spoken": True,
         "ending": "completed", "det": True}),
    "qh-f3-interest-thats-all": (
        ["What is this role about?", "Is it work from home or office?", "No, that's all.", "Yes, I'm interested."],
        {}, {"hold": ["enter", "exit_go_ahead"], "held": "__interest__", "interest": ["qna_hold_resume"],
             "interest_forbid": ["clarifier", "not_interested"], "no_clarifier_spoken": True,
             "ending": "completed", "det": True}),
    # (g) in hold: a callback request (today's callback flow) and a withdrawal.
    "qh-g1-callback-in-hold": (
        YES, {"q1": ["What are the shift timings?", "Is it work from home or office?",
                     "Okay, can you call me in the evening?", "Today around six pm works."]},
        {"hold": ["enter", "exit_callback"], "held": "q1", "ending": "callback", "q1_not_filed": True,
         "det": False}),
    "qh-g2-withdraw-in-hold": (
        YES, {"q1": ["What are the shift timings?", "Is it work from home or office?", "No, stop calling me."]},
        {"hold": ["enter", "exit_preempted"], "held": "q1", "ending": "opt_out", "q1_not_filed": True, "det": True}),
    # (h) in hold, "okay okay" over the answer before the check line was
    # delivered: not a go-ahead (ignored as a backchannel, or the check again;
    # never the held question next), then a real go-ahead.
    "qh-h-okay-over-answer": (
        YES, {"q1": ["What are the shift timings?", "Is it work from home or office?", "Okay okay.",
                     "Okay, go ahead.", A1]},
        {"hold": ["enter", "exit_go_ahead"], "held": "q1", "answer": ["q1", A1],
         "barge": "Okay okay.", "no_reask_next": "Okay okay.",
         "reask_after": "Okay, go ahead.", "ending": "completed",
         # Provider only: the deterministic HOLD reply is the check line alone
         # (no answer part), where an "okay" over it is rightly a go-ahead.
         "det": False}),
    # (i) in hold, a question plus a real answer in one turn: the answer is credited.
    "qh-i-question-plus-answer": (
        YES, {"q1": ["What are the shift timings?", "Is it work from home or office?",
                     "Is there a cab facility? " + A1]},
        {"hold": ["enter", "exit_other"], "forbid": ["round"], "held": "q1", "answer": ["q1", A1],
         "no_reask_after": "Is there a cab facility? " + A1, "ending": "completed", "det": True}),
    # (j) round 6, live false trigger (2026-12-25), invented words: two spoken
    # answers in a row, each with a rhetorical tag question; never a HOLD.
    "qh-j-tagged-answers": (
        YES, {"q1": [TAG_J1, TAG_J2]},
        {"forbid": ["enter", "round", "check_again"], "held": "q1", "answer": ["q1", TAG_J1],
         "ending": "completed", "no_check_line": True, "det": True}),
}


def build_source(name: str) -> dict:
    interest, replies, expect = SCENARIOS[name]
    turns = [{"speaker": s, "text": t, "gate": True} for s, t in GATE]
    turns.append({"speaker": "bot", "text": INTEREST_LINE, "gate": False})
    for index, text in enumerate(interest):
        if index:
            turns.append({"speaker": "bot", "text": PLACEHOLDER, "gate": False})
        turns.append({"speaker": "candidate", "text": text, "gate": False})
    if replies is not None:
        for row in PLAN:
            if expect.get("ending") in ("callback", "opt_out") and row["key"] != "q1":
                break  # the call ends on Q1
            turns.append({"speaker": "bot", "text": row["text"], "gate": False})
            lines = replies.get(row["key"], [FULL[row["key"]]])
            for index, text in enumerate(lines):
                if index:
                    barge = expect.get("barge") == text
                    turns.append({"speaker": "bot", "text": BARGE if barge else PLACEHOLDER, "gate": False})
                turns.append({"speaker": "candidate", "text": text, "gate": False})
    turns.append({"speaker": "bot", "text": "Thanks so much for your time, the team will review and get back to you.",
                  "gate": False})
    return {"session_id": name,
            "plan": {"source": "qna_hold_scenario", "question_count": len(PLAN), "questions": [dict(q) for q in PLAN]},
            "turns": [{"i": i, **t} for i, t in enumerate(turns)], "progress": [],
            "worker_context": {"role_title": ROLE, "interest_check": True, "bot_type": "cold"},
            "expect": {**{k: v for k, v in expect.items() if k != "det"}, "deterministic": expect.get("det", False)}}


def main() -> None:
    OUT.mkdir(exist_ok=True)
    for name in SCENARIOS:
        (OUT / f"{name}.json").write_text(json.dumps(build_source(name), indent=1) + chr(10), encoding="utf-8",
                                          newline=chr(10))
    (OUT / "SOURCE_COUNT").write_text(f"{len(SCENARIOS)}" + chr(10), encoding="utf-8", newline=chr(10))
    print(f"{len(SCENARIOS)} qna-hold scenarios in {OUT}")


if __name__ == "__main__":
    main()
