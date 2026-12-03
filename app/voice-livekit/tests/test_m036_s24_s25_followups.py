"""M036 S24 + S25 follow-ups found by the combined paid test (2026-12-03).
Synthetic lines only; no provider, network or database.

* Fix 1 (S24): a correction that carries a work word ("By the way, my last
  company is Scalar, not Scale.") is repaired once; real answers with a
  correction marker or a contrast and work vocabulary are never re-asked
  (pure readers AND the real native coordinator, S24 on equals S24 off).
* Fix 2 (S25): the exact request of the question-back turn (the S24
  deferral and an explicit "?" small-talk question) in the four switch
  states: S25 off adds nothing; a permitted turn has its "verified context
  only" lead scoped to role / pay / benefits / process questions and the
  casual message last; the cached prefix never changes.
"""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tests import test_m036_demo_call_tables as tables  # noqa: E402
from tests import test_m036_general_followups as g  # noqa: E402
from tests.test_m036_demo_call_missed_answers import PROD  # noqa: E402
from tools import m036_combined_eval as ev  # noqa: E402
import phone  # noqa: E402
import phone_casual_acks as ca  # noqa: E402
import phone_missed_answer as ma  # noqa: E402

S24_ON = {**PROD, ma.FLAG: "on"}
S24_OFF = {**PROD, ma.FLAG: "off"}

#: Generic questions with no reviewed slot shape (Fix 1 tables).
GENERIC = {
    "g_move": "Why did you move from your last job?",
    "g_products": "Which products did you handle?",
    "g_role": "What was your role there?",
    "g_shift": "Are you okay with the shift timings?",
    "g_employer": "Who was your last employer?",
    "g_workplace": "Where did you work before this?",
    "g_manager": "Who did you report to?",
    "g_company_name": "What is the name of your current company?",
    "g_team": "How big was your team?",
    "g_city": "Which city are you in right now?",
    # Orchestrator review 2026-12-03.
    "g_referral": "Who referred you to this role?",
    "g_head": "Who was your reporting head?",
    "g_client": "Who was your biggest client?",
    "g_brand": "Which brand did you sell for?",
    # Review round 2 (2026-12-03): yes / no and entity questions.
    "g_laptop2": "Do you have your own laptop?",
    "g_relocate": "Are you open to relocating?",
    "g_join2": "Can you join within two weeks?",
    "g_target": "Are you okay with a target-based role?",
    "g_employed": "Where are you currently employed?",
    "g_employer_now": "Who is your current employer?",
    "g_placed": "Where are you placed at the moment?",
    "g_employment": "Tell me about your current employment.",
    "g_org": "Which organisation are you associated with?",
    "g_mnc": "Which MNC are you with?",
    "g_report": "Who do you report to?",
    "g_under": "Whom do you work under?",
    "g_leader": "Who is your team leader?",
    "g_tl": "Who is your TL?",
    "g_product": "Which product do you sell?",
    "g_edtech": "Which edtech have you sold for?",
    "g_edtech_any": "Have you sold for any edtech before?",
    # Review round 2 NOTE 4: contrast-only answers to questions with no spec.
    "g_based": "Which city are you based in?",
    "g_qualification": "What is your highest qualification?",
    "g_mother_tongue": "What is your mother tongue?",
    "g_state": "Which state are you from?",
    "g_university": "Which university did you study at?",
    "g_preferred": "What is your preferred location?",
    "g_bank": "Which bank do you have your salary account with?",
    "g_laptop_brand": "Which laptop do you use?",
    "g_designation": "What is your current designation?",
}
QUESTION = {**tables.QUESTION, **GENERIC}

#: (question key, reply): a correction of an earlier detail that carries a
#: work word and settles nothing of the open question: repaired ONCE.
F1_MUST_REPAIR = (
    ("q3", "By the way, my last company is Scalar, not Scale."),     # the paid test's miss
    ("g_lang", "By the way, my last company is Scalar, not Scale."),  # generic, no slot spec
    ("q3", "Sorry, correction, the company is Scalar, not Scale."),
    ("q3", "Let me correct that, my manager's name is Ravi, not Rajiv."),
    ("q10", "By the way, my last company is Scalar, not Scale."),
    ("q2", "By the way, the company is not Scale, it is Scalar."),
    # Orchestrator review 2026-12-03: a bare "name" statement after a marker;
    # a lowercase marker correction keeps main's rule (unrelated branch).
    ("q3", "By the way, the name is Scalar, not Scale."),
    ("q3", "By the way, it's not acme, it is bigco."),
    # Review round 2 NOTE 4: a contrast alone, on a question WITH a reviewed spec.
    ("q3", "It's not Scale, it's Scalar."),
)

#: (question key, reply): real answers with a correction marker or a
#: contrast AND work vocabulary. Never re-asked (zero repairs).
F1_MUST_NOT_REPAIR = (
    ("g_move", "It's not the money, it's the growth."),
    ("g_move", "The reason was growth, not money."),
    ("q5", "It's not the money, it's the growth."),
    ("q5", "The reason was growth, not money."),
    ("g_change", "It's not the salary, it's the growth."),
    ("g_change", "By the way, it's not about the company, I just want better growth."),
    ("g_change", "Actually, it's not the company, it's the long commute."),
    ("g_change", "By the way, the company is fine, it's the role I want to change."),
    ("q10", "By the way, I also handled B2B sales."),
    ("g_products", "By the way, I also handled B2B sales."),
    ("g_products", "By the way, I also handled the enterprise sales products."),
    ("g_kind", "Actually I meant inside sales, not field sales."),
    ("g_kind", "By the way, it was inside sales, not field sales."),
    ("g_kind", "Correction, it was B2C sales, not B2B."),
    ("q5", "Not really a company, it was a small startup, I stayed two years."),
    ("g_role", "I meant to say my role was team lead."),
    ("q1", "I meant to say my role was team lead."),
    ("g_role", "By the way, my designation is Team Lead, not Advisor."),
    ("g_role", "By the way, I was a Team Lead, not an Advisor."),
    ("q4", "It is day shift, not night shift, and the office is fine."),
    ("g_shift", "It is day shift, not night shift, and the office is fine."),
    ("g_shift", "By the way, it was day shift, not night shift, at my company."),
    ("g_employer", "By the way, my last company is Infosys, not Wipro."),
    ("g_employer", "My last company is Infosys, not Wipro."),
    ("g_workplace", "My last company is Acme, not Bigco."),
    ("g_workplace", "By the way, my last company is Scalar, not Scale."),
    ("g_manager", "By the way, my manager's name is Ravi, not Rajiv."),
    ("g_company_name", "The company name is Scalar, not Scale."),
    ("g_company_name", "Sorry, correction, the company is Scalar, not Scale."),
    ("q1", "By the way, I am currently a team lead, not an advisor, at an edtech company."),
    ("q1", "Correction, my current company is Acme, not Bigco, and I am a senior advisor there."),
    ("q2", "Not always, but by the way my team was mostly above target."),
    ("q2", "It was not the target, it was the team average that I beat."),
    ("q3", "Correction, the calls were inbound, not outbound, mostly with students."),
    ("q3", "By the way, the talk time was not fixed, it depended on the leads."),
    ("q4", "Not night shifts, but day shifts at my last company were fine, and the office works."),
    ("q6", "It is not variable, it is all fixed salary."),
    ("q7", "By the way, my expectation is not fixed, the company can decide."),
    ("q7", "It's not about the package, it's about the role."),
    ("q8", "By the way, my notice is not fixed, my manager can release me early."),
    ("q9", "Not Bangalore, I am in Chennai but I can relocate for the job."),
    ("q9", "Correction, I stay in Whitefield, not Marathahalli, close to the office."),
    ("q10", "It was not coding, it was MBA courses, and no tech sales."),
    ("q10", "By the way, my products were MBA courses, not tech."),
    ("g_team", "By the way, my team was small, not big."),
    ("g_city", "By the way, it's Pune, not Mumbai, where my company is."),
    # Orchestrator review 2026-12-03.
    ("g_referral", "The name is Ravi, not Rajiv."),
    ("g_head", "The name is Ravi, not Rajiv."),
    ("g_client", "The company was Infosys, not Wipro."),
    ("g_brand", "The company is Byju's, not Unacademy."),
    ("q3", "not acme, it is bigco"),  # no marker, lowercase: when in doubt, advance
    # Review round 2 SHOULD 1 / NOTE 8: a naming statement with no marker is
    # ambiguous: it advances (moved here from the must-repair table).
    ("q3", "My last company is Scalar, not Scale."),
    ("q3", "The company name is Scalar, not Scale."),
    ("q1", "My company is Infosys, not Wipro."),
    ("q10", "My company is Infosys, not Wipro."),
    # Review round 2 BLOCKER 1: an answer after the naming statement.
    ("g_shift", "My last company is Scalar, not Scale. Yes."),
    ("g_lang", "By the way my company is Scalar, not Scale. Hindi."),
    ("g_city", "By the way my company is Scalar, not Scale. Pune."),
    ("q10", "My company is Scalar, not Scale. Yes."),
    ("g_target", "My Company Is Scalar, Not Scale. Yes Sure."),
    ("g_lang", "My Company Is Scalar, Not Scale. Hindi English."),
    ("g_lang", "My company is Scalar, not Scale. Hindi, English."),
    ("g_shift", "By the way, my company is Scalar, not Scale. No."),
    ("g_shift", "By the way, my company is Scalar, not Scale. Yes, sure."),
    ("g_city", "My company is Scalar, not Scale. Bangalore Only."),
    # Review round 2 BLOCKER 2: a yes / no answer before the name fix.
    ("g_shift", "Yes, by the way, my last company is Scalar, not Scale."),
    ("g_shift", "Yes, and by the way my company is Scalar, not Scale."),
    ("g_shift", "No, my last company is Scalar, not Scale."),
    ("g_laptop2", "Yes sir, by the way my company is Scalar, not Scale."),
    ("g_relocate", "Yes, my company is Scalar, not Scale."),
    ("g_relocate", "Yes. By the way, the company name is Scalar, not Scale."),
    ("g_join2", "Yes, by the way, my company is Scalar, not Scale."),
    ("q8", "Yes, by the way, my company is Scalar, not Scale."),
    ("q9", "Yes, by the way, my company is Scalar, not Scale."),
    ("g_shift", "Okay, my last company is Scalar, not Scale."),
    ("g_shift", "Sure, by the way, my last company is Scalar, not Scale."),
    ("g_shift", "Haan ji, my last company is Scalar, not Scale."),
    # Review round 2 SHOULD 1: entity questions in other wordings.
    ("g_employed", "My company is Infosys, not Wipro."),
    ("g_employed", "My current company is Infosys, not Wipro."),
    ("g_employer_now", "My company is Infosys, not Wipro."),
    ("g_placed", "My company is Infosys, not Wipro."),
    ("g_employment", "My company is Infosys, not Wipro."),
    ("g_org", "My company is Infosys, not Wipro."),
    ("g_mnc", "My company is Infosys, not Wipro."),
    ("g_report", "My manager is Ravi, not Rajiv."),
    ("g_under", "My manager is Ravi, not Rajiv."),
    ("g_leader", "My manager is Ravi, not Rajiv."),
    ("g_tl", "My manager is Ravi, not Rajiv."),
    ("g_referral", "My manager is Ravi, not Rajiv."),
    ("g_product", "The company name is Zoho, not Zomato."),
    ("g_edtech", "My last company is Byju's, not Unacademy."),
    ("g_edtech_any", "My last company is Byju's, not Unacademy."),
    ("g_employed", "By the way, my company is Infosys, not Wipro."),
    ("g_leader", "By the way, my manager is Ravi, not Rajiv."),
    ("g_edtech", "By the way, my last company is Byju's, not Unacademy."),
    # Review round 2 NOTE 4: a contrast-only answer on a question with no spec.
    ("g_based", "It's not Mumbai, it's Bangalore."),
    ("g_city", "It's not Mumbai, it's Bangalore."),
    ("g_qualification", "It's not BTech, it's BCA."),
    ("g_lang", "It's not Hindi, it's Kannada."),
    ("g_mother_tongue", "It's not Tamil, it's Telugu."),
    ("g_state", "It's not Kerala, it's Karnataka."),
    ("g_university", "It's not Anna, it's Amity."),
    ("g_preferred", "It's not Pune, it's Noida."),
    ("g_bank", "It's not HDFC, it's ICICI."),
    ("g_laptop_brand", "It's not Dell, it's Lenovo."),
    ("g_designation", "It's not Executive, it's Associate."),
    ("g_move", "It's Not The Money, It's The Growth."),
)


def slots_spec(question):
    import phone_question_slots
    return phone_question_slots.resolve_question_spec(question)


def _kind(key, text):
    question = QUESTION[key]
    dims = phone.phone_turn_dimensions(question, None, text)
    back = ma.question_back_shape(question, text)
    return back if back is not None else ma.missed_answer_kind(question, text, dims)


class TestFix1Tables(unittest.TestCase):
    def test_table_sizes(self):
        self.assertGreaterEqual(len(F1_MUST_NOT_REPAIR), 30)
        keys = {key for key, _ in F1_MUST_NOT_REPAIR}
        self.assertTrue(set(g.Q) <= keys, "every Sales Program Advisor question")
        self.assertTrue(keys & set(GENERIC) and keys & set(tables.GENERIC))

    def test_the_paid_test_reply_is_related_by_work_words_only(self):
        # The cause: the shared reader calls it on topic ("company").
        dims = phone.phone_turn_dimensions(QUESTION["q3"], None, F1_MUST_REPAIR[0][1])
        self.assertEqual(dims["topic_relation"], "related")
        self.assertEqual(dims["disposition"], phone.PHONE_ANSWER_ANSWERED)

    def test_must_repair_rows_are_corrections(self):
        for key, text in F1_MUST_REPAIR:
            with self.subTest(key=key, text=text):
                self.assertEqual(_kind(key, text), ma.CORRECTION)

    def test_must_not_repair_rows_get_no_repair(self):
        for key, text in F1_MUST_NOT_REPAIR:
            with self.subTest(key=key, text=text):
                self.assertIsNone(_kind(key, text))

    def test_existing_tables_are_unchanged(self):
        for key, text in tables.MUST_NOT_REPAIR:
            with self.subTest(key=key, text=text):
                self.assertIsNone(tables._kind(key, text))
        for key, text, kind in tables.MUST_REPAIR:
            with self.subTest(key=key, text=text):
                self.assertEqual(tables._kind(key, text), kind)

    def test_a_value_contrast_is_never_a_correction(self):
        # "it's not X, it's Y" with ordinary words is an answer shape, also
        # where the reply has no work word at all (before Fix 1 this row was
        # re-asked on a question with no slot spec).
        question = GENERIC["g_move"]
        text = "It's not the money, it's the growth."
        dims = phone.phone_turn_dimensions(question, None, text)
        self.assertEqual(dims["topic_relation"], "unrelated")
        self.assertIsNone(ma.missed_answer_kind(question, text, dims))

    def test_review_round_2_rules(self):
        # NOTE 4: a contrast alone repairs only on a question with a reviewed
        # spec; with a strong marker main's rule stands on every question.
        self.assertIsNone(slots_spec(GENERIC["g_based"]))
        self.assertIsNotNone(slots_spec(QUESTION["q3"]))
        self.assertEqual(_kind("g_lang", "By the way, it's not acme, it is bigco."), ma.CORRECTION)
        # BLOCKER 1: the extra words of a name are capitalised, never past a
        # sentence break.
        self.assertIsNone(ma._NAMING_YZ_RE.search("My last company is Scalar, not Scale. Yes."))
        self.assertFalse(ma._named_correction(QUESTION["q3"], "By the way, my company is Scalar, not Scale. Yes Fine."))
        # BLOCKER 2: no answer word in the lead.
        for word in ("yes", "no", "yeah", "okay", "ok", "sure", "haan", "ji", "nahi", "fine", "right"):
            self.assertNotIn(word, ma._NAMING_LEAD)

    def test_the_edit_distance_is_bounded(self):
        import time
        start = time.perf_counter()
        text = "By the way, it's not " + "b" * 990 + ", it's " + "c" * 990
        ma.missed_answer_kind(QUESTION["g_lang"], text, {"disposition": "answered", "topic_relation": "unrelated"})
        ma._contrasts(ma._clean("x" * 2000))
        self.assertFalse(ma._name_like("b" * 990, "c" * 990))
        self.assertLess(time.perf_counter() - start, 0.05)

    def test_name_like_sides(self):
        self.assertTrue(ma._name_like("Scalar", "Scale"))
        self.assertTrue(ma._name_like("scalar", "scale"))
        self.assertTrue(ma._name_like("acmex", "acme"))
        self.assertTrue(ma._name_like("Ravi", "Rajiv"))
        for y, z in (("growth", "money"), ("inside", "field"), ("day", "night"), ("I", "Scale"),
                     ("sales", "sales"), ("lead", "advisor")):
            with self.subTest(y=y, z=z):
                self.assertFalse(ma._name_like(y, z))

    def test_question_stopwords_are_the_shared_reader_s(self):
        self.assertEqual(ma._QUESTION_STOPWORDS, phone._TOPIC_STOPWORDS)

    def test_a_question_mark_figure_or_trailing_clause_always_advances(self):
        question = QUESTION["q3"]
        for text in (
            "By the way, my last company is Scalar, not Scale?",
            "By the way, my last company is Scalar, not Scale, I did 80 calls.",
            "By the way, my last company is Scalar, not Scale, and the calls were mostly inbound.",
            "By the way, my last company is Scalar, not Scale, I handled admissions there.",
            "Scalar, not Scale.",
        ):
            with self.subTest(text=text):
                self.assertIsNone(_kind("q3", text), text)
                self.assertIsNone(ma.missed_answer_kind(question, text, phone.phone_turn_dimensions(question, None, text)))


class TestFix1Coordinator(g._S13Coordinator):
    async def _run(self, clock, key, turns):
        type(self).QUESTIONS = ((key, QUESTION[key]), ("k_next", g.NEXT_Q))
        return await self.run_turns(clock, list(turns))

    def _go(self, key, turns, profile):
        return self.run_virtual(lambda clock: self._run(clock, key, turns), profile)

    def test_must_not_repair_rows_commit_as_with_the_child_off(self):
        for key, text in F1_MUST_NOT_REPAIR:
            with self.subTest(key=key, text=text):
                on = self._go(key, [text], S24_ON)
                off = self._go(key, [text], S24_OFF)
                for field in ("keys", "outcomes", "answer_reasks", "trace", "s13", "s07"):
                    self.assertEqual(on[field], off[field], field)

    def test_must_repair_rows_are_held_once_then_advance(self):
        for key, text in F1_MUST_REPAIR:
            with self.subTest(key=key, text=text):
                off = self._go(key, [text], S24_OFF)
                self.assertEqual(off["trace"][0]["keys"], [key], "today: committed at once")
                on = self._go(key, [text, text], S24_ON)
                first, second = on["trace"]
                self.assertEqual(first["keys"], [], "held: nothing committed")
                self.assertEqual(first["objective"], QUESTION[key], "the SAME question")
                self.assertIn(ma.MISSED_INSTRUCTION + QUESTION[key], first["instructions"])
                self.assertNotIn(g.NEXT_Q, first["instructions"])
                self.assertEqual(second["keys"], [key], "one repair per question, ever")


# ── Fix 2 (S25): the answer to a small-talk question back ─────────────────

S24_NAME, S25_NAME = ma.FLAG, ca.FLAG
DEFERRAL = "I'll get to that, but I want to check if you have heard about Scalar."
EXPLICIT = "Quick thing first, have you heard of Scalar?"


class _Capture(ev.OfflineModel):
    """The offline stand-in, recording every request (no network)."""

    def __init__(self):
        super().__init__()
        self.requests = []

    def chat(self, messages, *, max_tokens=ev.MAX_OUTPUT_TOKENS):
        self.requests.append([dict(m) for m in messages])
        return super().chat(messages, max_tokens=max_tokens)


def _states():
    base = ev.production_profile()
    return {
        "both_off": {**base, S24_NAME: "off", S25_NAME: "off"},
        "s24_only": {**base, S24_NAME: "on", S25_NAME: "off"},
        "s25_only": {**base, S24_NAME: "off", S25_NAME: "on"},
        "both_on": {**base, S24_NAME: "on", S25_NAME: "on"},
    }


def _question_back_turn(text):
    """For each switch state: (system prompt, the turn's per-turn messages,
    the turn's S24 / S25 log categories) of the request sent on the turn
    where the candidate says ``text`` on the current-CTC question."""
    scenario = ev.Scenario("fix2", ("s25",), {5: ev._r((text, False), ("My current CTC is eight lakhs a year.", True))})
    out = {}
    for state, profile in _states().items():
        model = _Capture()
        call = ev.run_one_call(scenario, profile, model, None)
        turn = next(t for t in call["turns"] if t["candidate"] == text)
        request = [r for r in model.requests if [m for m in r if m["role"] == "user"][-1]["content"] == text][-1]
        per_turn = [m["content"] for m in request if m["role"] == "system"][1:]
        logs = [c for t, c in turn.get("logs") or [] if t in ("phone_missed_answer", "phone_casual_acks")]
        out[state] = (request[0]["content"], per_turn, logs)
    return out


class TestFix2Lead(unittest.TestCase):
    def test_anchors_are_the_unedited_sources(self):
        # S24's constant is never edited; its lead carries the anchor once.
        self.assertEqual(ma.QUESTION_BACK_LEAD.count(ca.QUESTION_BACK_LEAD_ANCHOR), 1)

    def test_each_swap_is_anchored_and_count_checked(self):
        lead = ma.QUESTION_BACK_LEAD + "Authorized objective: X?"
        self.assertEqual(ca.phone_casual_question_back_lead(lead),
                         lead.replace(ca.QUESTION_BACK_LEAD_ANCHOR, ca.QUESTION_BACK_LEAD_CASUAL))
        gate = ca.GATE_QUESTION_LEAD_ANCHOR + " Then gently re-ask the SAME topic: X?"
        self.assertEqual(ca.phone_casual_question_back_lead(gate),
                         gate.replace(ca.GATE_QUESTION_LEAD_ANCHOR, ca.GATE_QUESTION_LEAD_CASUAL))
        plain = "Continue the live phone conversation naturally."
        self.assertIs(ca.phone_casual_question_back_lead(plain), plain)
        twice = ca.GATE_QUESTION_LEAD_ANCHOR + " " + ca.GATE_QUESTION_LEAD_ANCHOR
        self.assertIs(ca.phone_casual_question_back_lead(twice), twice)
        self.assertIsNone(ca.phone_casual_question_back_lead(None))

    def test_role_pay_benefit_and_process_questions_keep_the_verified_rule(self):
        for text in (ca.QUESTION_BACK_LEAD_CASUAL, ca.GATE_QUESTION_LEAD_CASUAL):
            self.assertIn(SCOPE, text)
            self.assertIn("from verified context only", text)
            self.assertIn("never invent", text)
            self.assertIn("relaxed, friendly person", text)
            self.assertIn("warm, light chat", text)
        self.assertIn("honest", ca.GATE_QUESTION_LEAD_CASUAL)
        self.assertIn("only for questions about " + SCOPE, ca.CASUAL_QUESTION_BACK_TEXT)
        self.assertIn("warm, light chat", ca.CASUAL_QUESTION_BACK_TEXT)
        self.assertIn("rather than a bare yes or no", ca.CASUAL_QUESTION_BACK_TEXT)
        self.assertIn("Keep the remark itself a statement.", ca.CASUAL_QUESTION_BACK_TEXT)

    def test_the_gate_anchor_is_in_the_answer_gate_s_text(self):
        # Review NOTE 9: a direct pin of the anchor to its source in agent.py
        # (the implicit string concatenation is one constant in the AST).
        import ast
        tree = ast.parse((Path(__file__).resolve().parents[1] / "agent.py").read_text(encoding="utf-8"))
        constants = [n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str)]
        self.assertEqual(sum(c.count(ca.GATE_QUESTION_LEAD_ANCHOR) for c in constants), 1)
        self.assertEqual(sum(c.count(ca.QUESTION_BACK_LEAD_ANCHOR) for c in constants), 0,
                         "S24's lead lives in phone_missed_answer only")


SCOPE = ("the role, the company you are hiring for or its office, the working conditions, pay, "
         "benefits or the hiring process")


class TestFix2Requests(unittest.TestCase):
    """The request of the question-back turn in the four switch states."""

    @classmethod
    def setUpClass(cls):
        cls.deferral = _question_back_turn(DEFERRAL)
        cls.explicit = _question_back_turn(EXPLICIT)

    def test_the_cached_prefix_never_changes(self):
        for turns in (self.deferral, self.explicit):
            self.assertEqual(len({system for system, _, _ in turns.values()}), 1)

    def test_s24_deferral_turn(self):
        off, s24, s25, both = (self.deferral[s] for s in ("both_off", "s24_only", "s25_only", "both_on"))
        # S25 alone: not a question back (S24 reads the deferral); exactly both-off.
        self.assertEqual(s25[1], off[1])
        self.assertNotIn("permitted_question_back", s25[2])
        # S24 alone: S24's unedited lead, nothing of S25.
        self.assertEqual(s24[2], ["question_back_deferral"])
        self.assertEqual(len(s24[1]), 1)
        self.assertTrue(s24[1][0].startswith(ma.QUESTION_BACK_LEAD))
        self.assertNotIn(ca.QUESTION_BACK_LEAD_CASUAL, s24[1][0])
        # Both on: the same instruction with its lead scoped, then the casual
        # message LAST.
        self.assertEqual(both[2], ["question_back_deferral", "permitted_question_back"])
        self.assertEqual(both[1], [
            s24[1][0].replace(ca.QUESTION_BACK_LEAD_ANCHOR, ca.QUESTION_BACK_LEAD_CASUAL),
            ca.CASUAL_QUESTION_BACK_TEXT.strip(),
        ])
        self.assertNotIn(ca.QUESTION_BACK_LEAD_ANCHOR, both[1][0])

    def test_explicit_question_mark_turn(self):
        off, s24, s25, both = (self.explicit[s] for s in ("both_off", "s24_only", "s25_only", "both_on"))
        # S25 off: today's gate re-ask, S24 changes nothing here.
        self.assertEqual(s24[1], off[1])
        self.assertEqual(len(off[1]), 1)
        self.assertEqual(off[1][0].count(ca.GATE_QUESTION_LEAD_ANCHOR), 1)
        # S25 on (with or without S24): the gate's lead scoped, the casual message last.
        for state in (s25, both):
            self.assertEqual(state[2], ["permitted_question_back"])
            self.assertEqual(state[1], [
                off[1][0].replace(ca.GATE_QUESTION_LEAD_ANCHOR, ca.GATE_QUESTION_LEAD_CASUAL),
                ca.CASUAL_QUESTION_BACK_TEXT.strip(),
            ])

    def test_nothing_on_a_permitted_turn_keeps_the_unscoped_verified_only_rule(self):
        for turns in (self.deferral, self.explicit):
            _, per_turn, _ = turns["both_on"]
            text = "\n".join(per_turn)
            self.assertNotIn(ca.QUESTION_BACK_LEAD_ANCHOR, text)
            self.assertNotIn(ca.GATE_QUESTION_LEAD_ANCHOR, text)
            self.assertEqual(per_turn[-1], ca.CASUAL_QUESTION_BACK_TEXT.strip())


class TestFix2EvalScenario(unittest.TestCase):
    def test_the_new_scenario_is_listed_next_to_the_deferral_one(self):
        names = [s.name for s in ev.SCENARIOS]
        self.assertIn("counter_question_deferral", names)
        self.assertIn("question_back_small_talk", names)
        scenario = next(s for s in ev.SCENARIOS if s.name == "question_back_small_talk")
        first = scenario.replies[5][0]
        self.assertTrue(first.text.endswith("?"))
        self.assertFalse(first.complete)

    def test_the_job_question_scenarios_take_the_two_question_back_paths(self):
        # Review round 2 SHOULD 2: a job question with "?" (the answer gate's
        # counter-question re-ask) and as an unpunctuated S24 deferral.
        by_name = {s.name: s for s in ev.SCENARIOS}
        q6 = g.Q["q6"]
        explicit = by_name["job_question_back"].replies[5][0].text
        deferral = by_name["job_question_deferral"].replies[5][0].text
        self.assertTrue(explicit.endswith("?"))
        self.assertTrue(phone.phone_turn_dimensions(q6, None, explicit)["candidate_question"])
        self.assertNotIn("?", deferral)
        self.assertEqual(ma.question_back_shape(q6, deferral), "deferral")

    def test_the_report_states_the_tool_limits(self):
        self.assertIn("no_reply", ev.REPORT_LIMITS)
        self.assertIn("rejection", ev.REPORT_LIMITS)
        self.assertIn("no_reply", ev.__doc__)


if __name__ == "__main__":
    unittest.main()
