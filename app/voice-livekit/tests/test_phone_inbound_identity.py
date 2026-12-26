"""M065: the reply to "Am I speaking to Priya?", through the real gate.

Every reply is run three times: the judge reads it rightly, the judge is down,
and the judge answers ``unclear``. The expected end of each run is written next
to the reply. The costs are not equal: a wrong "no" sends the candidate away as
a wrong number, a wrong "yes" names the role to a stranger, and "unclear" only
ends the call kindly.
"""

from __future__ import annotations

import types
import unittest

from tests import test_phone_inbound_gate as gate_case
from tests.test_phone_inbound_gate import CLOSED, DEFER, MATCHED, ROLE

import gate_judge
import phone
import phone_inbound as inbound

SELF, OTHER, UNCLEAR, BUSY, STOP = "self", "other", "unclear", "busy", "stop"
CONFIRMED, WRONG, UNSURE = gate_judge.INTENT_IDENTITY_CONFIRMED, gate_judge.INTENT_WRONG_PERSON, gate_judge.INTENT_UNCLEAR
QUESTION, LATER, OPT_OUT = gate_judge.INTENT_QUESTION, gate_judge.INTENT_NOT_NOW_BUSY, gate_judge.INTENT_OPT_OUT

#: (what a right judge says, end with it, end with the judge down, end with an unsure judge, replies)
TABLE = (
    (CONFIRMED, SELF, SELF, SELF, (  # a plain yes, or the name given as their own
        "Yes", "Yes.", "Yeah.", "Yep, speaking.", "Speaking.", "Yes, speaking.", "That's me.", "Yes, that's me.",
        "This is she.", "Correct.", "Right.", "Yes, correct.", "Yes yes, I am.", "Hello, yes.", "Oh yes, tell me.",
        "Yes, Priya.", "This is Priya.", "Yes, this is Priya.", "I am Priya.", "Priya speaking.", "Haan ji.",
        "Haan ji, boliye.", "Ji haan.", "Ji, bol rahi hoon.", "Haan, main bol raha hoon.", "Main bol rahi hoon.",
        "Main Priya hoon.", "Haan, Priya bol rahi hoon.", "Yes please, go ahead.")),
    (CONFIRMED, SELF, SELF, UNCLEAR, (  # a clear yes with more in it
        "Yes, I thought this was a wrong number.", "Yes I thought this was a wrong number",
        "Yes, my mother told me you called.", "Yes, no problem.", "Yes, I missed your call yesterday.",
        "Haan, mujhe call aaya tha.", "No, no, this is Priya.")),
    (LATER, BUSY, BUSY, UNCLEAR, (
        "Yes, but I'm driving right now.", "Yes, can you call me later?", "Yes, call me later please.")),
    (WRONG, OTHER, OTHER, OTHER, (  # a plain no, somebody else, or a stated wrong number
        "No", "No.", "No, no.", "Nope.", "Sorry, no.", "No, I'm not.", "No, not me.", "Nahi.", "Nahi ji.", "Ji nahi.",
        "Wrong number.", "Sorry, wrong number.", "You have the wrong number.", "No, you have the wrong number.",
        "This is a wrong number.", "I dialled the wrong number.", "I think you have the wrong number.", "Wrong number hai.", "Galat number hai.",
        "Yeh wrong number hai.", "Aapne galat number lagaya hai.", "There is no one by that name here.",
        "I am her mother.", "No, I am her mother. What is this about?", "This is his brother.",
        "Yes, this is her mother.", "Yes, I'm her husband.", "This is Priya's father.", "this is priyas mother",
        "no this is priya mother", "No, this is Priya mother.", "Priya's sister here.", "Her brother speaking.",
        "This is Priya, no wait, her sister.", "She is my sister.", "Priya is my wife.", "She is not here.",
        "She's not at home.", "Priya is not available.", "No, this is Vikram.", "I am not Priya.", "Not Priya.",
        "Main uski behen hoon.", "Main Priya ki mummy bol rahi hoon.", "Priya abhi ghar pe nahi hai.",
        "Woh nahi hai.", "This is Priya Mehta's father.", "Yes, I am her manager.", "There is no Priya here.",
        "I don't know any Priya.", "Yes, she is out.")),
    (QUESTION, UNCLEAR, UNCLEAR, UNCLEAR, (  # a question is never a no, and never a yes
        "Is this a wrong number?", "Is this a wrong number", "Wrong number?", "Wrong number hai kya?",
        "This is a wrong number, right?", "Yes, is this a wrong number?", "Yes, who is this?", "Yes who is this",
        "Yes, what is this about?", "Yes, is she not reachable on this?", "Yes is she not reachable on this",
        "Is she not there?", "She is not here?", "No, who is this?", "No, what happened?", "Who is this?", "Kaun?",
        "Haan, kaun?", "Kaun bol raha hai?", "What is this about?", "Priya?", "Yes?", "Speaking?")),
    (UNSURE, UNCLEAR, UNCLEAR, UNCLEAR, (  # another name, somebody being fetched, contradictions, noise
        "Priya.", "Priya", "Yes, this is Riya.", "This is Riya.", "Yes, this is Priyanka.", "Yes, this is Vikram.",
        "Yes, I'm answering for Priya.", "Yes, I am looking for Priya too.", "Yes, tell me who is this.",
        "Yes, may I know who is speaking", "Yes, but this is not my number.", "Yes, wrong.",
        "This is Priya Mehta's phone.",
        "Yes, hold on.", "Yes, one minute.", "Yes, I'll give her the phone.", "One second.",
        "I'll give her the phone.", "Yes, it's my wife's number.", "Yes, Priya is busy.", "Yes, he called me.",
        "This is Priya's phone.", "Yes, no.", "Haan nahi.", "Yes, you have the wrong number.",
        "I thought this was a wrong number.", "Maybe it's a wrong number.", "It's not a wrong number.",
        "No, it's me.", "No problem.", "Okay.", "Hmm.", "Hello?", "Sorry?",
        "Right now I'm at work.", "My brother is not here.", "I got a missed call from this number.")),
    (OPT_OUT, STOP, STOP, STOP, (
        "No, stop calling this number.", "Yes, but do not call me again.", "Wrong number, stop calling me.",
        "Please quit calling me.", "No more calls.", "Lose my number.", "This is Priya, take me off your list.")),
)


class ClosedQuestion(unittest.IsolatedAsyncioTestCase):
    async def end(self, reply, judge):
        case = gate_case.InboundGate()
        result = await case.gate(["I got a missed call.", reply], judge=judge, verdicts=["unclear"] * 3)
        self.spoken, posts = case.h.spoken, case.client.names()
        self.assertEqual(self.spoken[1], CLOSED)
        if "candidate.opt_out" in posts:
            return STOP
        if result.assessment_allowed:
            return SELF
        self.assertFalse(any(ROLE in line for line in self.spoken), reply)
        if case.client.kw(DEFER) and case.client.kw(DEFER)[0].get("inbound_deferral") == "wrong_person":
            return OTHER
        # One repeat of the question (then silence), unless they named somebody else.
        repeat = [] if inbound.gives_another_name(reply, "Priya") else [inbound.repeat_question_text("Priya")]
        return UNCLEAR if self.spoken[2:] == [*repeat, inbound.DEFERRAL_GOODBYE_TEXT] else BUSY

    async def test_the_table(self):
        self.assertGreaterEqual(sum(len(row[-1]) for row in TABLE), 100)
        for right, with_judge, down, unsure, replies in TABLE:
            for reply in replies:
                for mode, judge, want in (("right", {reply: right}, with_judge), ("down", None, down),
                                          ("unsure", {reply: UNSURE}, unsure)):
                    with self.subTest(reply=reply, judge=mode):
                        self.assertEqual(await self.end(reply, judge), want)

    async def test_a_judge_that_missed_the_stop_loses_nothing(self):
        for reply, wrong in (("No, stop calling this number.", WRONG), ("Yes, but do not call me again.", CONFIRMED),
                             ("Wrong number, stop calling me.", WRONG)):
            self.assertEqual(await self.end(reply, {reply: wrong}), STOP)

    async def test_two_readings_that_contradict_each_other_are_unclear(self):
        for reply, wrong in (("Yes, speaking.", WRONG), ("Yes, this is her mother.", CONFIRMED),
                             ("This is Priya's father.", CONFIRMED)):
            self.assertEqual(await self.end(reply, {reply: wrong}), UNCLEAR)

    async def test_a_yes_from_somebody_else_is_asked_once_more(self):
        for reply in ("Yes, father speaking.", "Yes, I am the husband.", "Yes, this is the office.",
                      "Yes, it is, but not Priya.", "Yes, reception.", "Yes, this is Vikram."):
            for judge in ({reply: CONFIRMED}, None):
                if judge is None and "Vikram" in reply:
                    continue  # the judge down: another name ends the call kindly
                for last, end in (("No, she is my daughter.", "wrong_person"), ("Yes, speaking.", None)):
                    with self.subTest(reply=reply, judge=judge, last=last):
                        case, phases = gate_case.InboundGate(), {}
                        result = await case.gate(["Hello?", reply, last], judge=judge, verdicts=["unclear"] * 3,
                                                 phase_out=phases)
                        self.assertEqual(case.h.spoken[1:3], [CLOSED, inbound.repeat_question_text("Priya")])
                        self.assertEqual(result.assessment_allowed, end is None)
                        self.assertEqual("not_the_candidate" in phases, end is not None)
                        if end:
                            self.assertEqual(case.client.kw(DEFER)[0].get("inbound_deferral"), end)
                            self.assertFalse(any(ROLE in line for line in case.h.spoken))

    async def test_a_form_of_address_behind_the_yes_is_no_relative(self):
        for reply in ("Yes sister.", "Yes, brother.", "Yes yes brother.", "Yeah brother, go ahead.", "Haan bhaiya, boliye.",
                      "Haan didi, bataiye.", "Yes sister, speaking.", "Haan bhai, bol raha hoon.", "Yes boss."):
            for judge in ({reply: CONFIRMED}, None):
                with self.subTest(reply=reply, judge=judge):
                    self.assertEqual(await self.end(reply, judge), SELF)
                    self.assertNotIn(inbound.repeat_question_text("Priya"), self.spoken)
        reply = "Yes brother, who is this?"  # a yes with a question: as without the address
        for asked_again in (False, True):
            self.assertEqual(inbound.read_identity_reply(reply, "Priya", asked_again=asked_again),
                             inbound.read_identity_reply("Yes, who is this?", "Priya", asked_again=asked_again))
        for reply in ("Yes, brother speaking.", "Yes, this is the brother.", "Yes, sister this side.", "Yes, father.",
                      "Yes, husband.", "Yes, mother."):
            for judge in ({reply: CONFIRMED}, None):
                with self.subTest(reply=reply, judge=judge):
                    self.assertEqual(await self.end(reply, judge), UNCLEAR)
            self.assertEqual(inbound.read_identity_reply(reply, "Priya", asked_again=True), inbound.IDENTITY_UNCLEAR)

    async def test_her_own_name_first_and_then_a_relative_is_no_no(self):
        for reply, ends in (("Yes, I'm Priya, Rahul's wife.", (SELF,)), ("Yes, this is Priya, Mr Sharma's daughter.", (SELF,)),
                            ("Priya speaking, I'm Rahul's sister.", (SELF, UNCLEAR))):
            with self.subTest(reply=reply):
                self.assertFalse(inbound.says_somebody_else(reply, ("Priya", "Sharma")))
                self.assertEqual(await self.end(reply, {reply: CONFIRMED}), SELF)
                self.assertIn(await self.end(reply, None), ends)
        for reply in ("Priya's father speaking.", "Yes, I'm Priya's husband.", "This is Priya's mother.",
                      "Priya is my wife, tell me.", "This is Priya, no wait, her sister."):
            with self.subTest(reply=reply):
                self.assertTrue(inbound.says_somebody_else(reply, ("Priya", "Sharma")))
                self.assertEqual(await self.end(reply, None), OTHER)

    async def test_a_yes_of_their_own_stays_one(self):
        for reply in ("Yes, speaking.", "Yes, this is Priya.", "Yes, I'm at the office.", "Yes, this is she.",
                      "Yes, it's my office number.", "Haan bhai, bol rahi hoon.", "Yes, Priya here, I am a manager."):
            for judge in ({reply: CONFIRMED}, None):
                self.assertEqual(await self.end(reply, judge), SELF, reply)
        reply = "Yes, Priya speaking, my father picked up first."
        self.assertEqual(await self.end(reply, {reply: CONFIRMED}), SELF)

    async def test_the_identity_model_has_no_name_backstop_here(self):
        case = gate_case.InboundGate()
        reply = "Hello this is Priya mother only"
        await case.gate(["Who's this?", reply], verdicts=["other_person"])
        self.assertEqual(case.client.kw(DEFER)[0].get("inbound_deferral"), "wrong_person")

    async def test_a_call_that_was_cut_off_is_not_resumed_for_a_relative(self):
        durable = types.SimpleNamespace(ok=True, gate_recorded=True, role_title=ROLE, status="ok")
        case = gate_case.InboundGate()
        result = await case.gate(["Hello?", "no this is priya mother"], durable=durable,
                                 judge={"no this is priya mother": WRONG})
        self.assertFalse(result.assessment_allowed)
        self.assertNotIn(inbound.RESUME_TEXT, case.h.spoken)


class RecordedName(unittest.IsolatedAsyncioTestCase):
    """The name on record may start with an initial or a title."""

    def test_the_real_parts(self):
        for record, parts in (("K. S. Rahul", ("Rahul",)), ("S Priya", ("Priya",)), ("Mohd Irfan", ("Irfan",)),
                              ("Dr Priya", ("Priya",)), ("Md. Irfan Khan", ("Irfan", "Khan")), ("KS Rahul", ("Rahul",)),
                              ("Om Prakash", ("Om", "Prakash")), ("K", ("K",)), ("", ()), (None, ()), ("12345", ())):
            self.assertEqual(inbound.record_names(record), parts, record)

    async def test_the_person_is_known_and_called_by_the_real_name(self):
        for record, given in (("K. S. Rahul", "Rahul"), ("S Priya", "Priya"), ("Mohd Irfan", "Irfan"),
                              ("Dr Priya", "Priya"), ("M Karthik Raja", "Karthik")):
            spoken_name = inbound.record_names(record)[0]
            case = gate_case.InboundGate()
            result = await case.gate([f"This is {given}."], candidate_name=record)
            self.assertTrue(result.assessment_allowed)
            self.assertIn(f"Hi {spoken_name}, thanks for calling back.", case.h.spoken[1])
            result = await case.gate(["Hello?", f"No, this is {given}."], candidate_name=record)
            self.assertIn(f"Am I speaking to {spoken_name}?", case.h.spoken[1])
            self.assertTrue(result.assessment_allowed)

    async def test_a_relative_who_says_the_name_first_hears_no_role(self):
        for reply in ("This is Priya Sharma's husband", "I am Priya Sharma's father", "Priya father here",
                      "Priyas father speaking", "Priya mother this side", "This is Priyas grandmother",
                      "Priya ki mummy", "Mr Sharma here"):
            for judge in (None, {reply: WRONG}):
                with self.subTest(reply=reply, judge=judge):
                    case = gate_case.InboundGate()
                    result = await case.gate([reply, "No."], judge=judge)
                    self.assertEqual(case.h.spoken[1:], [CLOSED, inbound.WRONG_PERSON_TEXT])
                    self.assertFalse(result.assessment_allowed)
            if reply == "Mr Sharma here":
                continue
            case = gate_case.InboundGate()
            await case.gate(["Hello?", reply], verdicts=["unclear"] * 2)
            self.assertEqual(case.h.spoken[1:], [CLOSED, inbound.WRONG_PERSON_TEXT])

    async def test_the_family_name_alone_needs_a_yes(self):
        # Asked once more even with a yes beside it; then the yes counts.
        for reply in ("Yes, Sharma speaking.", "Yes, Mr Sharma speaking.", "Yes, this is Sharma.", "Yes, Sharma."):
            for judge in (None, {reply: CONFIRMED}, {reply: UNSURE}):
                for last in (reply, "Yes."):
                    with self.subTest(reply=reply, judge=judge, last=last):
                        case = gate_case.InboundGate()
                        result = await case.gate(["Hello?", reply, last], judge=judge, verdicts=["unclear"] * 3)
                        self.assertEqual(case.h.spoken[1:3], [CLOSED, inbound.repeat_question_text("Priya")])
                        self.assertTrue(result.assessment_allowed)
        for reply in ("Yes.", "Yes, Priya.", "Yes, Priya Sharma.", "Yes, this is Priya Sharma.", "Yes, Sharma, Priya Sharma."):
            with self.subTest(reply=reply):
                case = gate_case.InboundGate()
                result = await case.gate(["Hello?", reply], judge={reply: CONFIRMED})
                self.assertNotIn(inbound.repeat_question_text("Priya"), case.h.spoken)
                self.assertTrue(result.assessment_allowed)
        for reply in ("Sharma here.", "This is Sharma.", "Sharma.", "Main Sharma hoon."):
            for judge in (None, {reply: CONFIRMED}):
                with self.subTest(reply=reply, judge=judge):
                    case = gate_case.InboundGate()
                    result = await case.gate([reply, reply, "Yes, Sharma speaking."], judge=judge, verdicts=["unclear"] * 3)
                    self.assertEqual(case.h.spoken[1:3], [CLOSED, inbound.repeat_question_text("Priya")])
                    self.assertTrue(result.assessment_allowed)
                    result = await case.gate([reply, reply, reply], judge=judge, verdicts=["unclear"] * 3)
                    self.assertFalse(result.assessment_allowed)
                    self.assertFalse(any(ROLE in line for line in case.h.spoken))
        for record, reply, known in (("Priya Sharma", "Sharma Priya here.", True), ("Sharma", "Sharma here.", True),
                                     ("S Priya", "This is Priya.", True), ("K. Rahul", "Rahul here.", True),
                                     ("K. Rahul Nair", "Nair here.", False)):
            names = inbound.record_names(record)
            self.assertEqual(inbound.read_caller_name(reply, names)[0] == inbound.NAME_MATCH, known, reply)
            self.assertEqual(inbound.read_identity_reply(reply, names) == inbound.IDENTITY_YES, known, reply)

    def test_spellings_of_one_name(self):
        for given, record in (("Preeya", "Priya"), ("Pooja", "Puja"), ("Swathi", "Swati")):
            self.assertEqual(inbound.read_caller_name(f"This is {given}.", record)[0], inbound.NAME_MATCH)
        for given, record in (("Riya", "Priya"), ("Priyanka", "Priya"), ("Rahul", "Priya")):
            self.assertNotEqual(inbound.read_caller_name(f"This is {given}.", record)[0], inbound.NAME_MATCH)


class FirstReply(unittest.IsolatedAsyncioTestCase):
    async def second_line(self, reply, judge=None):
        case = gate_case.InboundGate()
        await case.gate([reply, "No."], judge=judge)
        self.case = case
        return case.h.spoken[1]

    async def test_only_the_exact_name_given_as_their_own_matches_at_once(self):
        for reply in ("This is Priya.", "Hi, this is Priya.", "Priya.", "Priya Sharma", "Priya speaking.",
                      "Hello, Priya here.", "My name is Priya, I got a missed call.", "Priya bol rahi hoon.",
                      "Hello Priya speaking"):
            with self.subTest(reply=reply):
                self.assertEqual(await self.second_line(reply), MATCHED)
        for reply in ("Hello Priya", "Hello, Priya.", "Hi Priya?", "Haan, Priya.", "This is Riya.", "Priyanka here.",
                      "This is Priyanka.", "This is Priya's mother.", "this is priyas mother", "this is priya mother",
                      "This is Priya, no wait, her sister.", "Priya's sister speaking.", "I am calling for Priya.",
                      "This is Priya Mehta's phone.", "This is Priya Mehta's father."):
            with self.subTest(reply=reply):
                self.assertEqual(await self.second_line(reply), CLOSED)
                self.assertNotIn(ROLE, " ".join(self.case.h.spoken))

    async def test_a_judge_that_hears_somebody_else_stops_the_match(self):
        reply = "This is Priya but please do not worry about it"
        self.assertEqual(await self.second_line(reply, {reply: WRONG, "No.": WRONG}), CLOSED)

    async def test_a_stop_in_the_first_reply(self):
        for reply in ("Quit calling me.", "Wrong number, stop calling me.", "Lose my number.", "No more calls please."):
            for judge in (None, {reply: WRONG}):
                with self.subTest(reply=reply, judge=judge):
                    case = gate_case.InboundGate()
                    await case.gate([reply], judge=judge)
                    self.assertIn("candidate.opt_out", case.client.names())

    async def test_what_hints_at_a_stop_or_reads_as_a_refusal_goes_to_the_judge(self):
        for reply in ("no calls", "quit it", "leave me alone", "enough now", "I refuse", "I decline", "No thanks"):
            asked = []

            async def judge(text):
                asked.append(text)
                return OPT_OUT
            case = gate_case.InboundGate()
            with self.subTest(reply=reply):
                await case.gate([reply], judge_identity=judge)
                self.assertIn("candidate.opt_out", case.client.names())

    def test_a_remark_about_calls_is_no_order_to_stop(self):
        for text in ("I had no more calls from you after that.", "Did you quit calling people?", "I lost my number.",
                     "There were no calls yesterday.", "I do sixty calls a day."):
            self.assertFalse(inbound.asks_to_stop_calls(text), text)


class ConsentReply(unittest.IsolatedAsyncioTestCase):
    async def test_a_wrong_number_said_after_the_name_check(self):
        for reply, end in (("Oh, I thought this was a wrong number.", None), ("You have the wrong number.", "wrong_person"),
                           ("Wrong number, stop calling me.", STOP)):
            case = gate_case.InboundGate()
            with self.subTest(reply=reply):
                await case.gate(["This is Priya."], consent=phone.CLASSIFY_WRONG_NUMBER, consent_reply_out=[reply])
                if end == STOP:
                    self.assertIn("candidate.opt_out", case.client.names())
                else:
                    self.assertEqual(case.client.kw(DEFER)[0].get("inbound_deferral"), end)


class OutboundKeepsItsBackstop(unittest.IsolatedAsyncioTestCase):
    async def test_the_default_is_unchanged(self):
        async def infer(_prompt):
            return "other_person"
        reply = "No no, this is Priya only"
        self.assertEqual(await phone.phone_classify_identity(reply, "Priya Sharma", infer=infer), "self")
        self.assertEqual(await phone.phone_classify_identity(
            reply, "Priya Sharma", infer=infer, record_name_backstop=False), "other_person")


if __name__ == "__main__":
    unittest.main()
