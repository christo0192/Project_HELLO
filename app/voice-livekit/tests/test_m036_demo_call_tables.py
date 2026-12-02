"""M036 S24 (PHONE_MISSED_ANSWER_REPAIR): the "must not be re-asked" and
"must be repaired once" tables. Synthetic lines only.

* Pure readers (`phone_missed_answer`): zero repairs on every MUST_NOT_REPAIR
  row; exactly the expected kind on every MUST_REPAIR row.
* The real native coordinator (S12 virtual clock, production profile):
  every MUST_NOT_REPAIR row commits on its first turn with the child ON
  exactly as with it OFF (no S24 hold, no re-ask); every MUST_REPAIR row is
  held once with the child ON (same question, nothing committed) and
  committed on the first turn with it OFF; the same reply a second time is
  never repaired again (one repair per question, ever).
"""
from __future__ import annotations

import unittest

from tests import test_m036_general_followups as g
from tests.test_m036_demo_call_missed_answers import PROD
import phone
import phone_missed_answer as ma

FLAG = ma.FLAG
ON = {**PROD, FLAG: "on"}
OFF = {**PROD, FLAG: "off"}

#: Generic questions with no reviewed slot shape.
GENERIC = {
    "g_night": "Are you comfortable working night shifts?",
    "g_where": "Where are you currently based?",
    "g_years": "How many years of sales experience do you have?",
    "g_laptop": "Do you have a laptop and a stable internet connection?",
    "g_change": "Why are you looking for a change?",
    "g_b2c": "Have you sold any B2C products before?",
    "g_lang": "Which languages can you speak comfortably?",
    "g_join": "Can you join within two weeks?",
    "g_kind": "What kind of sales have you done so far?",
}
QUESTION = {**g.Q, **GENERIC}

#: (question key, reply): never repaired by S24. >= 40 rows across the ten
#: Sales Program Advisor questions, >= 15 rows of generic questions.
MUST_NOT_REPAIR = (
    # q1 intro (excluded shape)
    ("q1", "I mean recently in the sales role. Company called Acme."),
    ("q1", "My name is Rahul and I live in Pune."),
    ("q1", "I am a fresher, I just finished my MBA."),
    ("q1", "Currently I am a senior advisor at an edtech company."),
    # q2 results
    ("q2", "I always beat them."),
    ("q2", "Mostly above target, around 110 percent."),
    ("q2", "I was consistently on target."),
    ("q2", "Not every month, but most months I got there."),
    # q3 talk time and calls
    ("q3", "Around three hours, and eighty calls."),
    ("q3", "About 120 calls daily and four hours of talk time."),
    ("q3", "Close to three hours of talk time with about a hundred dials."),
    # q4 day shifts + office
    ("q4", "Yes, I have done day shifts and the office is fine."),
    ("q4", "I worked day shifts at my last job and Koramangala is okay for me."),
    ("q4", "Haan ji, day shift kiya hai, office bhi theek hai."),
    ("q4", "Day shifts are fine, I have done them before, and I can come to the office."),
    # q5 tenure
    ("q5", "I was at Acme for two years, then moved for a better role."),
    ("q5", "Only one company so far, three years."),
    ("q5", "I have been with the same company since I started."),
    ("q5", "No, I just worked in one company and I have been with them for three years."),
    # q6 current CTC
    ("q6", "Six lakhs."),
    ("q6", "Around 4.5 LPA fixed."),
    ("q6", "I am not working right now."),
    ("q6", "I'd rather not say."),
    ("q6", "I'm a fresher."),
    ("q6", "Six."),
    # q7 expected CTC
    ("q7", "Around 8 lakhs, and I'm open to negotiating."),
    ("q7", "Twelve LPA, slightly negotiable."),
    ("q7", "Expecting 10 lakhs, not negotiable."),
    # q8 notice
    ("q8", "Thirty days."),
    ("q8", "I can join immediately."),
    ("q8", "Two weeks notice, I can start by then."),
    # q9 location
    ("q9", "Whitefield."),
    ("q9", "I stay in Marathahalli."),
    ("q9", "Nice, staying in Ricefield."),
    ("q9", "No, I am in Chennai but I can relocate."),
    # q10 products + tech
    ("q10", "I sold MBA programs, and yes, some data science courses."),
    ("q10", "Mostly upskilling courses for working professionals, including coding."),
    ("q10", "Software development courses, so tech, yes."),
    ("q10", "Yes, coding bootcamps for working professionals."),
    # a one-clause answer, a trailing courtesy question, mixed language
    ("q4", "Yes, done day shifts, office works. Is that fine?"),
    ("q8", "Fifteen days, I think that is okay, right?"),
    # generic questions with no reviewed shape
    ("g_night", "Yes."),
    ("g_night", "Yeah, absolutely."),
    ("g_night", "No."),
    ("g_night", "Sure, no problem."),
    ("g_night", "My wife works nights too so it suits us."),
    ("g_where", "Whitefield."),
    ("g_where", "Pune."),
    ("g_where", "I stay in Indiranagar."),
    ("g_years", "Five."),
    ("g_years", "About three years."),
    ("g_laptop", "Yes, both."),
    ("g_laptop", "Haan, dono hai."),
    ("g_change", "Better growth, honestly."),
    ("g_change", "I want to move into edtech sales. Is that okay?"),
    ("g_b2c", "Yes, insurance and loans."),
    ("g_b2c", "Never, only B2B."),
    ("g_lang", "English, Hindi and Kannada."),
    ("g_lang", "Hindi and English, thoda Tamil bhi."),
    ("g_join", "Yes, I can."),
    ("g_join", "No, I need a month."),
    ("g_kind", "Inbound leads mostly, for online courses."),
    ("g_kind", "Field sales for a bank."),
    # Review B1 (2026-12-02): the six false positives the review proved, then
    # ordinary narrative answers where "before that", "first" or "later" occur.
    ("q1", "Currently I am a business development associate at Acme. Before that, I was in customer support at Bigco."),
    ("q1", "I work at Acme in inside sales. Before that, I did my graduation in commerce."),
    ("q1", "First I would like to introduce myself, my name is Rahul and I am a BDA at Acme."),
    ("q1", "First let me introduce myself, I am Priya, working as an admission counsellor."),
    ("q1", "I'll come to that, my name is Rahul and I sold courses at Unacademy."),
    ("q1", "Can you tell, I am Rahul and I handled admissions counselling at an edtech."),
    ("q2", "Mostly above target. Before that, at my first job I was below target in the first quarter."),
    ("q1", "First, I did my engineering, then I moved into sales at an edtech company."),
    ("q1", "I started in a call centre, later I moved to inside sales for online courses."),
    ("q1", "Before joining my current company, I was a teacher at a coaching centre."),
    ("q1", "My first job was in retail, later I joined Acme as a sales advisor."),
    ("q1", "First of all, thank you for the call, I am a counsellor at an online learning platform."),
    ("q1", "Later I want to grow into a team lead role, right now I am a senior advisor."),
    ("q1", "I am a sales advisor, first at Bigco and now at Acme."),
    ("q1", "Let me first tell you, I have been in inside sales since I graduated."),
    ("q2", "First quarter I struggled, later I was above target every month."),
    ("q2", "Before that role I never had targets, at Acme I usually hit them."),
    ("q2", "I hit target most months, first I was slow but later I picked up."),
    ("q2", "Later in the year I crossed my target, the first few months were tough."),
    ("q2", "Mostly above target, I can tell you I was top of my team."),
    ("q5", "I was at Bigco first, then moved to Acme for better growth."),
    ("q5", "First company was a call centre, I left because there was no growth."),
    ("q5", "Before that I was at Bigco, I left because the team was shut down."),
    ("q5", "I joined Acme later, after leaving Bigco because of the long hours."),
    ("q5", "First I was in retail for a while, then I came to edtech for the pay."),
    ("q5", "I'll come to the reasons, I stayed at Bigco for a while and then joined Acme."),
    ("q5", "Later I left Bigco because the commute was very long."),
)

#: (question key, reply, expected kind): repaired exactly once by S24.
#: "deferral" / "indirect" route through the question-back path.
MUST_REPAIR = (
    # correction of an earlier detail
    ("q3", "By the way, it is not Acme, it is Acmex.", ma.CORRECTION),
    ("q10", "Just a correction, the name is Acmex, not Acme.", ma.CORRECTION),
    ("g_lang", "By the way, it is not Acme, it is Acmex.", ma.CORRECTION),
    # deflection / deferral with a question back and no question mark
    ("q6", "I will come to that, but first I want to check whether you have heard of Acmex.", "deferral"),
    ("q6", "I'll tell you that later.", "deferral"),
    ("q7", "Let me come back to that, can we talk about the role first.", "deferral"),
    ("q9", "Before that, can you tell me where the office is exactly.", "indirect"),
    ("g_where", "I want to know whether your office has parking first.", "indirect"),
    ("q2", "Do you know what the targets are for this role.", "indirect"),
    # pure filler / garble with no content word of the question
    ("q10", "No. Regular score which is into normal gardening.", ma.GARBLE),
    ("q3", "Purple elephant dancing slowly across the river.", ma.GARBLE),
    ("q4", "Blue chairs stacked beside the garden gate.", ma.GARBLE),
    ("q3", "Hmm, so, like, you know, well, okay.", ma.GARBLE),
    # a bare yes / no that settles no part of a reviewed multi-part question
    ("q4", "Sure.", ma.BARE_BINARY),
    ("q4", "um, yeah.", ma.BARE_BINARY),
    ("q4", "Haan ji.", ma.BARE_BINARY),
    ("q4", "Okay sure.", ma.BARE_BINARY),
)


def _kind(key, text):
    question = QUESTION[key]
    dims = phone.phone_turn_dimensions(question, None, text)
    back = ma.question_back_shape(question, text)
    return back if back is not None else ma.missed_answer_kind(question, text, dims)


class TestTableSizes(unittest.TestCase):
    def test_tables_meet_the_brief(self):
        spa = [row for row in MUST_NOT_REPAIR if row[0] in g.Q]
        generic = [row for row in MUST_NOT_REPAIR if row[0] in GENERIC]
        self.assertGreaterEqual(len(spa), 40)
        self.assertEqual({row[0] for row in spa}, set(g.Q))
        self.assertGreaterEqual(len(generic), 15)
        kinds = {row[2] for row in MUST_REPAIR}
        self.assertTrue({ma.CORRECTION, ma.GARBLE, ma.BARE_BINARY, "deferral", "indirect"} <= kinds)


class TestPureReaders(unittest.TestCase):
    def test_must_not_repair_rows_get_no_repair(self):
        for key, text in MUST_NOT_REPAIR:
            with self.subTest(key=key, text=text):
                self.assertIsNone(_kind(key, text))

    def test_must_repair_rows_get_their_kind(self):
        for key, text, kind in MUST_REPAIR:
            with self.subTest(key=key, text=text):
                self.assertEqual(_kind(key, text), kind)


class TestCoordinatorTables(g._S13Coordinator):
    async def _run(self, clock, key, turns):
        type(self).QUESTIONS = ((key, QUESTION[key]), ("k_next", g.NEXT_Q))
        return await self.run_turns(clock, list(turns))

    def _go(self, key, turns, profile):
        return self.run_virtual(lambda clock: self._run(clock, key, turns), profile)

    def test_must_not_repair_rows_commit_as_with_the_child_off(self):
        for key, text in MUST_NOT_REPAIR:
            with self.subTest(key=key, text=text):
                on = self._go(key, [text], ON)
                off = self._go(key, [text], OFF)
                for field in ("keys", "outcomes", "answer_reasks", "trace", "s13", "s07"):
                    self.assertEqual(on[field], off[field], field)

    def test_must_repair_rows_are_held_once_then_advance(self):
        for key, text, kind in MUST_REPAIR:
            with self.subTest(key=key, text=text):
                off = self._go(key, [text], OFF)
                self.assertEqual(off["trace"][0]["keys"], [key], "baseline commits at once")
                on = self._go(key, [text, text], ON)
                first, second = on["trace"]
                self.assertEqual(first["keys"], [], "held: nothing committed")
                if kind not in ("deferral", "indirect"):
                    # The question-back route keeps its inherited objective
                    # bookkeeping; its instruction names the owed question.
                    self.assertEqual(first["objective"], QUESTION[key], "the SAME question")
                self.assertIn(QUESTION[key], first["instructions"])
                self.assertNotIn(g.NEXT_Q, first["instructions"])
                # One repair per question, ever: the same reply again advances.
                self.assertEqual(second["keys"], [key])


if __name__ == "__main__":
    unittest.main()
