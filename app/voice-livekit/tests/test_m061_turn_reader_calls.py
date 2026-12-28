"""The turn reader in whole calls, through the REAL phone coordinator.

The model's reading of each turn is scripted (`T(...)`), its delay too; the
turns, the questions and the role are invented. What is asserted is what a
candidate or a recruiter sees: which question the reply carries, whether the
check line is there, which question was filed and how. Several turns carry NO
word the word readers know, and some readings contradict the words on purpose:
with the switch on, only the reading may tick a question off.
"""
from __future__ import annotations

import asyncio
import functools
import json
import os
import unittest
from unittest.mock import patch

from tests import test_m061_owner_call_replay as replay
from tests.test_m061_owner_call_replay import A1, A2, A3, CHECK_LINE, GO_AHEAD, HOLD_CHECK, ON, Q1, Q2, Q3, _turn_text
from tests.test_phone_gate import _FakeSpeech
from tests.test_phone_turn_reader import CONFIG, Fake, breaker
import phone_candidate_qna_hold as hold
import phone_doubt_ask
import phone_turn_reader as reader

#: The switches of today's phone worker, and the older set without the
#: doubt readers (S24, S26, S27): the reader must not need them.
READER_ON = {**ON, "PHONE_TURN_READER": "on", "PHONE_MISSED_ANSWER_REPAIR": "on",
             "PHONE_DOUBT_PART_ASK": "on", "PHONE_AUTO_QUESTION_PARTS": "on"}
READER_ON_PLAIN = {**ON, "PHONE_TURN_READER": "on"}
FIRST_ANSWER = replay.agent_mod.PHONE_ANSWER_THEIR_QUESTION_LEAD
INVITATION = hold.INVITATION_LINE


class T:
    """One candidate turn and what the model reads in it."""

    def __init__(self, text, answers="no", asks="no", more=False, go_on=False, *, delay=0.05, later=(), whole=(),
                 **step):
        self.text, self.delay, self.later, self.step = text, delay, tuple(later), step
        #: Readings of longer turns that begin with these words.
        self.whole = tuple(whole)
        self.reading = {"asks": asks, "answers": answers, "more": more, "go_on": go_on}


def ask(text, **kw):
    return T(text, asks="question", **kw)


def full(text, **kw):
    return T(text, "full", **kw)


GO = T(GO_AHEAD, go_on=True)
#: The candidate hangs up here (the last step of a script).
HANG_UP = object()
FULL1, FULL2, FULL3 = full(A1), full(A2), full(A3)
NOTHING = {"asks": "no", "answers": "no", "more": False, "go_on": False}


class _Model(Fake):
    """The provider: answers from the script, by the turn's words and by the
    question it is asked about. Keeps what it was asked."""

    def __init__(self, script, texts):
        super().__init__()
        script = [said for said in script if said is not HANG_UP]
        self.by_turn = {reader.same_words(t.text): t for said in script for t in (said, *said.whole)}
        self.now = None
        self.keys = {text: key for key, text in texts.items()}
        self.seen = []
        self.down = False

    async def request(self, **kw):
        data = json.loads(kw["json"]["messages"][1]["content"][len("DATA "):])
        self.seen.append(data)
        words = reader.same_words(data["turn"])
        said = self.by_turn.get(words)
        if self.now is not None and reader.same_words(self.now.text) == words:
            said = self.now  # the same words can mean something else later
        delay = said.delay if said is not None else 0.05
        if isinstance(delay, list):  # one after the other: the first request, the second one ...
            delay = delay.pop(0) if len(delay) > 1 else delay[0]
        reading = dict(said.reading) if said is not None else dict(NOTHING)
        key = next((k for text, k in self.keys.items() if data["pending"].startswith(text[:40])), None)
        if said is not None and said.later:
            reading["answers"] = "full" if key in said.later else reading["answers"]
        # Requests overlap: each one is a provider of its own.
        failed = self.down or (said is not None and said.step.get("fails"))
        return await Fake(json.dumps(reading), delay=delay, error=RuntimeError("down") if failed else None).request(**kw)


class _ReaderCall(replay._ReplayCall):
    MODE = "on"
    PROFILE = READER_ON
    #: How long the API takes to file one row.
    COMMIT_SEC = 0.0
    #: How long the line stays open after the last turn.
    TAIL_SEC = 3.0

    async def coordinator(self, **kwargs):
        result = await super().coordinator(**kwargs)
        client, commit = result[3], result[3].commit_boundary

        @functools.wraps(commit)
        async def slow(*args, **kw):
            await asyncio.sleep(self.COMMIT_SEC)
            return await commit(*args, **kw)

        if self.COMMIT_SEC:
            client.commit_boundary = slow
        return result

    async def _one(self, hooks, client, agent, said, window):
        """One turn as the session delivers it: finals first, then the hook."""
        if said.step.get("before") is not None:
            said.step["before"](hooks, agent)
        started = asyncio.get_running_loop().time()
        self.model.now = said
        window.on_final(said.text)
        await asyncio.sleep(said.step.get("endpoint", 0.3))
        meanwhile = said.step.get("meanwhile")
        other = asyncio.ensure_future(meanwhile(self, hooks, agent)) if meanwhile is not None else None
        context = await self.turn(hooks, said.text)
        if other is not None:
            context.items += (await other or [])
        took = asyncio.get_running_loop().time() - started - said.step.get("endpoint", 0.3)
        return context, took

    async def replay(self, clock, script):
        model = _Model(script, replay.TEXT)
        notes = []
        loop = asyncio.get_running_loop()
        window = reader.TurnReaderWindow(
            mode=self.MODE, config=CONFIG, transport=model, breaker=breaker(), clock=loop.time,
            log=lambda category, **fields: notes.append((category, fields)))
        self.window, self.model = window, model
        if getattr(self, "DOWN", False):
            model.down = True
        self.COORDINATOR_EXTRA = {"turn_reader_window": window} if self.MODE is not None else {}
        agent, session, state, client, hooks = await self.coordinator()
        try:
            hooks["assistant_delivery_complete"].set()
            trace = []
            for said in script:
                if said is HANG_UP:
                    hooks["close_event"].set()
                    hooks["agent_listening"].set()
                    await asyncio.wait({hooks["task"]}, timeout=30)
                    break
                context, took = await self._one(hooks, client, agent, said, window)
                await asyncio.sleep(.05)
                snapshot = agent._endpointing_reply_snapshot
                trace.append({
                    "text": said.text, "took": took,
                    "instructions": "\n".join(str(i.get("content")) for i in context.items),
                    "fallback": snapshot.get("fallback"), "objective": snapshot.get("objective"),
                    "keys": list(client.committed_keys),
                    "outcomes": [row["disposition"] for row in client.boundaries],
                    "answer_reasks": dict(agent._answer_reask_counts),
                    "asks_flag": agent._m061_turn_asks, "policy": agent._turn_policy,
                })
                if not context.items:
                    await asyncio.sleep(.8)
                    continue
                if said.step.get("unheard"):  # the next words come before any audio of this reply
                    hooks["reply_started"].set()
                    hooks["speech_first_audio"].clear()
                    hooks["assistant_delivery_complete"].clear()
                    hooks["reply_handle"][0] = _FakeSpeech()
                    continue
                if said.step.get("queued"):
                    # The next words waited behind this reading: the SDK cuts the
                    # reply before it has started and runs the next hook at once.
                    hooks["reply_started"].clear()
                    hooks["speech_first_audio"].clear()
                    hooks["assistant_delivery_complete"].clear()
                    hooks["reply_handle"][0] = _FakeSpeech()
                    hooks["reply_handle"][0].interrupted = True
                    continue
                agent._prior_turn_interrupted_snapshot()["value"] = False  # a new reply starts
                self.deliver(hooks, snapshot.get("fallback") or "")
                if said.step.get("cut"):  # barged in: the line was heard only in part
                    hooks["assistant_delivery_complete"].clear()
                    agent._prior_turn_interrupted_snapshot()["value"] = True
                    continue
                await agent._on_reply_delivered(False, hooks["speech_sequence"][0])
                await asyncio.sleep(said.step.get("bot", 1.5))
            await asyncio.sleep(self.TAIL_SEC)
            return {
                "trace": trace, "keys": list(client.committed_keys), "notes": notes, "spoken": list(session.spoken),
                "outcomes": [row["disposition"] for row in client.boundaries],
                "rows": {row["question_key"]: row for row in client.boundaries},
                "answer_reasks": dict(agent._answer_reask_counts), "hold_logs": [],
                "terminal": hooks.get("terminal_reason"),
            }
        finally:
            await self.close(hooks)

    def run_call(self, script, profile=None):
        return super().run_call(profile or self.PROFILE, script)

    def assert_filed(self, out, index, *keys):
        self.assertEqual(out["trace"][index]["keys"], list(keys), self.explain(out, index))

    @staticmethod
    def said(out, key):
        return " ".join(t["text"] for t in out["rows"][key]["turns"] if t["speaker"] == "candidate")

    def reply(self, out, index):
        return _turn_text(out["trace"][index])

    def assert_question_answered(self, out, index, key):
        """Their question is answered and ``key`` asked, in one reply, no hold."""
        self.assert_owed(out, index, key)
        self.assertRegex(self.reply(out, index), r"answer it (?:first|briefly)", self.explain(out, index))
        self.assertNotRegex(self.reply(out, index), HOLD_CHECK, self.explain(out, index))


#: A caller who asks six questions in a row, none of them an answer, only two
#: with a form the word readers know.
SIX = (
    ask("uh, before that, uh, can can I know like what the company does"),
    ask("um, I also wanted to know like how many people are working there right now"),
    ask("um, I don't know. Where is the company located?"),
    ask("uh, can I know which uh this one, which area the office is in"),
    ask("uh, I wanna know what the shift timing is."),
    ask("So uh before that one more thing. I came across some very bad reviews about the company online. "
        "Is it even true?"),
)


class TestTheOwnersCall(_ReaderCall):
    def test_six_questions_tick_nothing_off_and_the_question_comes_back(self):
        out = self.run_call(SIX + (GO, FULL1, FULL2, FULL3))
        self.assert_question_answered(out, 0, "q1")  # one question: answered, and question 1 again
        for index in range(1, 6):
            self.assert_hold(out, index, "q1")
        for index in range(7):
            self.assert_filed(out, index)
            self.assert_no_answer_reask_spent(out, index, "q1")
        self.assert_owed(out, 6, "q1")  # "okay, go ahead"
        self.assertNotRegex(_turn_text(out["trace"][6]), HOLD_CHECK)
        self.assertEqual(out["keys"], ["q1", "q2", "q3"])
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)
        self.assertTrue(out["rows"]["q1"]["turns"][0]["text"].endswith(Q1), out["rows"]["q1"])
        self.assertEqual(self.said(out, "q1"), A1)  # none of the six is part of the answer


class TestWhatOneTurnDoes(_ReaderCall):
    """The reading decides, whatever the words look like."""

    def test_an_answer_with_question_words_is_filed(self):
        text = "what I do is I log how many tickets came in, where they came from and why, in Freshdesk"
        out = self.run_call((full(text), FULL2, FULL3))
        self.assert_filed(out, 0, "q1")
        self.assert_owed(out, 0, "q2")
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)

    def test_a_question_that_looks_like_an_answer_is_not_filed(self):
        text = "I have used Freshdesk and Zendesk for tickets and there you people work on something else I believe"
        out = self.run_call((ask(text), FULL1, FULL2, FULL3))
        self.assert_filed(out, 0)
        self.assert_question_answered(out, 0, "q1")
        self.assertEqual(self.said(out, "q1"), A1)

    def test_a_question_the_reader_misses_ticks_nothing_off(self):
        # A miss (asks "no", answers "no") costs one gentle re-ask, never the question.
        for text in ("so the product we sell is what a course or software", "health insurance and PF these things are covered"):
            with self.subTest(text):
                out = self.run_call((T(text), T(text + " I mean"), FULL1, FULL2, FULL3))
                self.assert_filed(out, 0)
                self.assert_filed(out, 1)
                self.assert_owed(out, 0, "q1")
                self.assert_owed(out, 1, "q1")
                self.assertEqual(out["outcomes"], ["asked_answered"] * 3)
                self.assertEqual(self.said(out, "q1"), A1)

    def test_the_word_readers_can_only_make_her_more_careful(self):
        text = "What is the company headcount?"
        out = self.run_call((T(text), FULL1, FULL2, FULL3))
        self.assert_question_answered(out, 0, "q1")
        self.assert_no_answer_reask_spent(out, 0, "q1")
        # Read as part of the answer, and the words ask something: both count
        # (that ask answers their question first), and the next one holds.
        out = self.run_call((T("Is it remote?", "partly"), ask("saturdays"), GO, FULL1, FULL2, FULL3))
        self.assert_filed(out, 0)
        self.assertIn(phone_doubt_ask.PARTLY_INSTRUCTION, self.reply(out, 0))
        self.assert_hold(out, 1, "q1")
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)
        # Read as a full answer: the words change nothing.
        out = self.run_call((full("Zendesk, you know it, right?"), FULL2, FULL3))
        self.assert_filed(out, 0, "q1")
        self.assertNotIn(FIRST_ANSWER, self.reply(out, 0))

    def test_answer_and_question_in_one_turn(self):
        text = "Freshdesk mostly, and evenings I would be at home for this one or not"
        out = self.run_call((full(text, asks="question"), ask("and the team there is big"), GO, FULL2, FULL3))
        self.assert_filed(out, 0, "q1")
        self.assert_owed(out, 0, "q2")
        self.assertIn(FIRST_ANSWER, self.reply(out, 0))
        self.assert_hold(out, 1, "q2")  # the second turn in a row that asks something
        self.assert_owed(out, 2, "q2")
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)

    def test_answer_and_more_to_ask(self):
        out = self.run_call((
            full("Freshdesk and Exotel, and there are two things I need to know from you", more=True),
            ask("first is the leave policy"), GO, FULL2, FULL3))
        self.assert_filed(out, 0, "q1")
        self.assertIn(INVITATION, self.reply(out, 0))
        self.assertNotIn(Q2, self.reply(out, 0))
        self.assert_hold(out, 1, "q2")
        self.assert_owed(out, 2, "q2")
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)

    def test_more_alone_opens_the_hold(self):
        out = self.run_call((T("a few doubts are there from my side", more=True), ask("leaves and all"), GO, FULL1))
        self.assertIn(INVITATION, self.reply(out, 0))
        self.assertNotIn(Q1, self.reply(out, 0))
        self.assert_hold(out, 1, "q1")
        self.assert_owed(out, 2, "q1")
        self.assert_filed(out, 3, "q1")

    def test_part_of_the_answer_gets_one_ask_for_the_rest(self):
        out = self.run_call((T("for tickets it was Freshdesk", "partly"), T("nothing for the calls", "partly"), FULL2, FULL3))
        self.assert_filed(out, 0)
        self.assertIn(phone_doubt_ask.PARTLY_INSTRUCTION, self.reply(out, 0))
        self.assert_filed(out, 1, "q1")
        self.assert_owed(out, 1, "q2")
        self.assertIn("Freshdesk", self.said(out, "q1"))
        self.assertIn("nothing for the calls", self.said(out, "q1"))
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)

    def test_the_reply_to_that_ask_settles_the_question_whatever_it_is(self):
        out = self.run_call((T("for tickets it was Freshdesk", "partly"), T("that much only"), FULL2, FULL3))
        self.assert_filed(out, 1, "q1")
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)

    def test_a_question_after_that_ask_keeps_it_open(self):
        out = self.run_call((T("for tickets it was Freshdesk", "partly"), ask("calls means the outbound ones or"),
                             T("Exotel", "partly"), FULL2, FULL3))
        self.assert_filed(out, 1)
        self.assertIn(phone_doubt_ask.PARTLY_INSTRUCTION, self.reply(out, 1))
        self.assert_filed(out, 2, "q1")

    def test_the_missing_part_is_asked_twice_at_most(self):
        again = T("which part do you mean, the calls or the tickets", asks="repeat")
        out = self.run_call((T("for tickets it was Freshdesk", "partly"),) + (again,) * 6)
        asks = [phone_doubt_ask.PARTLY_INSTRUCTION in self.reply(out, index) for index in range(3)]
        self.assertEqual(asks, [True, True, False])
        self.assert_filed(out, 1)
        self.assert_filed(out, 2, "q1")
        self.assert_owed(out, 2, "q2")
        self.assertEqual((out["outcomes"][0], self.said(out, "q1")), ("asked_answered", "for tickets it was Freshdesk"))

    def test_their_questions_do_not_count_as_asks_for_the_missing_part(self):
        out = self.run_call((T("for tickets it was Freshdesk", "partly"), ask("the leaves part"),
                             T("which part do you mean", asks="repeat"), T("Exotel", "partly")))
        self.assert_filed(out, 2)
        self.assertIn(phone_doubt_ask.PARTLY_INSTRUCTION, self.reply(out, 2))
        self.assert_filed(out, 3, "q1")

    def test_a_refusal_is_filed_as_declined(self):
        out = self.run_call((T("that I would keep to myself", "declined"), FULL2, FULL3))
        self.assert_filed(out, 0, "q1")
        self.assert_owed(out, 0, "q2")
        self.assertEqual(out["outcomes"], ["asked_declined", "asked_answered", "asked_answered"])

    def test_i_do_not_know_gets_one_shorter_ask_and_then_the_plan_goes_on(self):
        out = self.run_call((T("no idea honestly", "unable"), T("really could not tell you", "unable"), FULL2, FULL3))
        self.assert_filed(out, 0)
        self.assertIn(phone_doubt_ask.NOT_ANSWERED_INSTRUCTION, self.reply(out, 0))
        self.assert_filed(out, 1, "q1")
        self.assert_owed(out, 1, "q2")  # no third time
        self.assertNotIn(Q1, self.reply(out, 1))
        self.assertEqual(out["outcomes"], ["asked_unanswered", "asked_answered", "asked_answered"])

    def test_after_the_shorter_ask_an_answer_counts(self):
        out = self.run_call((T("no idea honestly", "unable"), FULL1, FULL2, FULL3))
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)

    def test_turns_that_give_nothing_have_todays_limit(self):
        out = self.run_call((T("the weather here is very nice"), T("yesterday it was raining all day long"),
                             T("tomorrow it will rain again they say"), FULL2, FULL3))
        self.assert_owed(out, 0, "q1")
        self.assert_owed(out, 1, "q1")
        self.assert_filed(out, 2, "q1")
        self.assertEqual(out["outcomes"], ["asked_unanswered", "asked_answered", "asked_answered"])


class TestWhatOneTurnDoesWithoutTheDoubtReaders(TestWhatOneTurnDoes):
    PROFILE = READER_ON_PLAIN


class TestTheCheckLine(_ReaderCall):
    """In a hold "yes" belongs to the check line, never to the question."""

    def test_yes_i_have_never_ticks_the_question_off(self):
        for words in ("yes I have", "yes yes I do have"):
            for answers in ("full", "partly"):
                with self.subTest(words=words, answers=answers):
                    out = self.run_call((ask("the leaves part"), ask("the salary day also"),
                                         T(words, answers, go_on=True), FULL1, FULL2, FULL3))
                    self.assert_hold(out, 1, "q1")
                    self.assert_filed(out, 2)
                    self.assert_owed(out, 2, "q1")
                    self.assertEqual(out["outcomes"], ["asked_answered"] * 3)
                    self.assertEqual(self.said(out, "q1"), A1)

    def test_an_answer_in_the_hold_counts(self):
        out = self.run_call((ask("the leaves part"), ask("the salary day also"), FULL1, FULL2, FULL3))
        self.assert_filed(out, 2, "q1")
        self.assert_owed(out, 2, "q2")

    def test_more_in_the_hold(self):
        out = self.run_call((ask("the leaves part"), ask("the salary day also"), T("one more is there", more=True),
                             ask("parking"), GO, FULL1))
        self.assertIn(INVITATION, self.reply(out, 2))
        self.assert_hold(out, 3, "q1")
        self.assert_owed(out, 4, "q1")

    def test_hello_noise_and_bare_sounds_in_the_hold(self):
        out = self.run_call((ask("the leaves part"), ask("the salary day also"), T("Hello?"), T("hmm"), GO, FULL1))
        self.assert_hold(out, 2, "q1")
        for index in range(5):
            self.assert_filed(out, index)
        self.assert_owed(out, 4, "q1")
        self.assert_filed(out, 5, "q1")


class TestTheReadingBelongsToItsTurn(_ReaderCall):
    def test_the_same_word_said_to_another_line_is_read_again(self):
        # "yes" to "anything else you'd like to ask?", then to "what would you like to know?".
        out = self.run_call((ask("the leaves part"), ask("the salary day also"), T("yes", more=True),
                             T("yes", go_on=True), FULL1, FULL2, FULL3))
        self.assertIn(INVITATION, self.reply(out, 2))
        self.assert_owed(out, 3, "q1")
        self.assertNotIn(INVITATION, self.reply(out, 3))
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)

    def test_the_early_reading_is_used(self):
        out = self.run_call(SIX + (GO, FULL1, FULL2, FULL3))
        self.assertEqual((self.window.reused, self.window.sent), (10, 10))
        counts = {category: fields["option_count"] for category, fields in out["notes"] if category.startswith("summary_")}
        self.assertEqual(counts, {"summary_sent": 10, "summary_reused": 10, "summary_missed": 0})

    def test_the_closing_begins_while_the_turn_is_being_read(self):
        """The turn goes the way it goes when it comes after that change, and
        the way it goes today."""
        def begins(_hooks, agent):
            agent._closing_state_machine.state = replay.agent_mod.ClosingState.CLOSING_PENDING

        async def later(_case, hooks, agent):
            await asyncio.sleep(0.4)
            begins(hooks, agent)

        replies = []
        for mode, step in (("on", {"meanwhile": later}), ("on", {"before": begins}), ("off", {"before": begins})):
            self.MODE = mode
            out = self.run_call((ask("the leaves part", delay=1.0, endpoint=0.1, **step),),
                                {**READER_ON, "PHONE_TURN_READER": mode})
            self.assertEqual(out["keys"], [])
            replies.append(out["trace"][0]["instructions"])
        self.assertTrue(replies[0])
        self.assertEqual(replies[0], replies[1])
        self.assertEqual(replies[0], replies[2])

    #: Three finals of one answer; the last one makes it a question.
    PIECES = ("the tickets one", "I mean the tool", "or is it given by you")

    def _in_three_pieces(self, changed=None):
        """The second and the third final overlap: the hook of the second one
        ends while the third one is still being read."""
        texts = [" ".join(self.PIECES[:n]) for n in (1, 2, 3)]

        def quick_commit(hooks, agent):
            real = self.window.verdict

            async def verdict(ctx, text, **kw):
                if kw.get("settle"):  # the commit gets a reading as soon as it may ask for one
                    return reader.TurnReading("no", "full", False, False)
                return await real(ctx, text, **kw)
            self.window.verdict = verdict

        async def the_third(case, hooks, agent):
            await asyncio.sleep(0.3)
            hooks["reply_started"].set()
            hooks["speech_first_audio"].clear()
            if changed is not None:
                changed()
            return (await case.turn(hooks, self.PIECES[2])).items

        late = full(texts[0], delay=2.0, endpoint=0.05, unheard=True)
        late.whole = (full(texts[1], delay=0.6), ask(texts[2], delay=0.9))
        second = T(self.PIECES[1], before=quick_commit, endpoint=0.0, meanwhile=the_third)
        return self.run_call((late, second))

    def test_the_end_of_one_hook_does_not_release_a_newer_one(self):
        out = self._in_three_pieces()
        self.assertEqual(out["keys"], [], out["notes"])
        self.assertIn(Q1, self.reply(out, 1))
        self.assertNotIn(Q2, self.reply(out, 1))

    def test_a_newer_turn_takes_the_words_along(self):
        async def goes_on(case, hooks, agent):
            await asyncio.sleep(0.4)
            hooks["reply_started"].set()
            hooks["speech_first_audio"].clear()
            hooks["assistant_delivery_complete"].clear()
            return (await case.turn(hooks, "and Exotel for the calls")).items

        whole = full("I have used Freshdesk and Exotel for the calls", delay=0.6)
        out = self.run_call((T("I have used Freshdesk", "partly", delay=1.0, endpoint=0.1, whole=(whole,),
                               meanwhile=goes_on), FULL2, FULL3))
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)
        self.assertEqual(self.said(out, "q1"), whole.text)
        self.assertNotIn(phone_doubt_ask.PARTLY_INSTRUCTION, self.reply(out, 0))


class TestPartOfTheAnswerWithAQuestion(_ReaderCall):
    """"partly" and a question in one turn never ticks the question off."""
    PURE = "one thing that I would want to understand is which tickets these are"

    def test_their_question_is_answered_and_only_the_rest_is_asked(self):
        out = self.run_call((ask("Freshdesk for tickets, and phones are given by you", answers="partly"),
                             T("Exotel", "partly"), FULL2, FULL3))
        self.assert_filed(out, 0)
        self.assertRegex(self.reply(out, 0), r"asked you something, answer it first")
        self.assertIn(phone_doubt_ask.PARTLY_INSTRUCTION, self.reply(out, 0))
        self.assert_filed(out, 1, "q1")
        self.assertIn("Freshdesk", self.said(out, "q1"))
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)

    def test_when_her_line_was_cut(self):
        out = self.run_call((full(A1, cut=True), ask(self.PURE, answers="partly"), FULL2, FULL3))
        self.assert_filed(out, 1, "q1")
        self.assert_owed(out, 1, "q2")
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)
        self.assertIn("charged twice", self.said(out, "q2"))

    def test_when_the_short_ask_is_spent(self):
        out = self.run_call((T("could not tell you", "unable"), ask(self.PURE, answers="partly"),
                             ask(self.PURE + " really", answers="partly"), GO, FULL1, FULL2, FULL3))
        for index in range(4):
            self.assert_filed(out, index)
        self.assert_owed(out, 1, "q1")
        self.assert_hold(out, 2, "q1")
        self.assert_owed(out, 3, "q1")
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)

    def test_after_the_open_part_was_asked(self):
        out = self.run_call((T("for tickets it was Freshdesk", "partly"), ask(self.PURE, answers="partly"),
                             T("Exotel", "partly"), FULL2, FULL3))
        self.assert_filed(out, 1)
        self.assert_owed(out, 1, "q1")
        self.assert_filed(out, 2, "q1")

    def test_part_of_the_answer_and_more_to_ask(self):
        out = self.run_call((T("Freshdesk for tickets, a few doubts are there also", "partly", more=True),
                             ask("the notice for leaves"), GO, T("Exotel for calls", "partly"), FULL2, FULL3))
        self.assert_filed(out, 0)
        self.assertIn(INVITATION, self.reply(out, 0))
        self.assert_hold(out, 1, "q1")
        self.assert_filed(out, 2)
        self.assert_filed(out, 3, "q1")
        self.assertIn("Freshdesk", self.said(out, "q1"))


class TestAnswersInAHold(_ReaderCall):
    """She asks her own questions again only after they said go on."""
    HOLD = (ask("the leaves part"), ask("the salary day also"))

    def test_part_of_the_answer_with_a_question_stays_in_the_hold(self):
        out = self.run_call(self.HOLD + (ask("Freshdesk only, but the pay part", answers="partly"), GO,
                                         T("Exotel for calls", "partly"), FULL2, FULL3))
        self.assert_hold(out, 2, "q1")
        self.assert_owed(out, 3, "q1")
        self.assert_filed(out, 4, "q1")
        self.assertIn("Freshdesk", self.said(out, "q1"))

    def test_the_whole_answer_with_a_question_settles_it_and_holds_the_next_one(self):
        out = self.run_call(self.HOLD + (full(A1 + " but the pay part", asks="question"), ask("saturdays"), GO,
                                         FULL2, FULL3))
        self.assert_filed(out, 2, "q1")
        self.assert_hold(out, 2, "q2")
        self.assert_hold(out, 3, "q2")
        self.assert_filed(out, 4, "q1")
        self.assert_owed(out, 4, "q2")
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)


SATURDAY = "Are you okay with working on Saturdays?"


class _YesNoCall(_ReaderCall):
    """The first question can be answered by the same words as the check line."""

    def setUp(self):
        super().setUp()
        plan = (("q1", SATURDAY, True),) + tuple(replay.PLAN[1:])
        for change in (patch.object(replay, "PLAN", plan), patch.dict(replay.TEXT, {"q1": SATURDAY}),
                       patch.object(type(self), "QUESTIONS", tuple((k, t) for k, t, _ in plan))):
            change.start()
            self.addCleanup(change.stop)


class TestNoInAHold(_YesNoCall):
    HOLD = (ask("the leaves part"), ask("the salary day also"))

    def test_no_after_the_check_line_is_no_answer_to_a_yes_no_question(self):
        for words in ("no", "no no", "nothing else", "nope, that's all", "yes", "all good", "okay sure", "no no no"):
            for answers in ("full", "declined"):
                with self.subTest(words=words, answers=answers):
                    out = self.run_call(self.HOLD + (T(words, answers), full("Saturdays are fine for me"), FULL2, FULL3))
                    self.assert_filed(out, 2)
                    self.assert_owed(out, 2, "q1")
                    self.assertEqual(self.said(out, "q1"), "Saturdays are fine for me")
                    self.assertEqual(out["outcomes"], ["asked_answered"] * 3)

    def test_an_answer_that_names_the_thing_counts(self):
        out = self.run_call(self.HOLD + (full("no Saturdays are not possible for me"), FULL2, FULL3))
        self.assert_filed(out, 2, "q1")


WIND_DOWN = "Do you have any questions about the role, team, company, or process?"


class TestTheLastQuestion(_ReaderCall):
    """No goodbye and no "any questions?" while a reading is open."""

    def test_a_question_instead_of_the_last_answer(self):
        for delay in (0.05, 2.0):
            with self.subTest(delay=delay):
                out = self.run_call((FULL1, FULL2, ask("and the shift part", delay=delay), FULL3))
                self.assertNotIn(WIND_DOWN, self.reply(out, 2))
                self.assert_question_answered(out, 2, "q3")
                self.assert_filed(out, 2, "q1", "q2")
                self.assertIn(WIND_DOWN, self.reply(out, 3))
                self.assertEqual(out["outcomes"], ["asked_answered"] * 3)

    def test_the_last_answer_read_late(self):
        out = self.run_call((FULL1, FULL2, full(A3, delay=2.0)))
        self.assertIn(WIND_DOWN, self.reply(out, 2))
        self.assertEqual(out["outcomes"], ["asked_answered"] * 3)

    def test_the_last_answer_never_read(self):
        out = self.run_call((FULL1, FULL2, full(A3, delay=9.0), full(A3 + " daily", delay=9.0)))
        self.assert_owed(out, 2, "q3")
        self.assertNotIn(WIND_DOWN, self.reply(out, 2))
        self.assertIn(WIND_DOWN, self.reply(out, 3))
        self.assertEqual(out["outcomes"], ["asked_answered", "asked_answered", None])


class TestShadow(_ReaderCall):
    MODE = "shadow"
    PROFILE = {**READER_ON, "PHONE_TURN_READER": "shadow"}

    def test_every_turn_is_compared_also_those_the_words_took(self):
        out = self.run_call((ask("What is the company headcount?"), ask("Is it work from home?"),
                             ask("um, I also wanted to know like how many people are working there right now"), FULL2))
        compared = [category for category, _ in out["notes"] if category.startswith("shadow_")]
        self.assertEqual(len(compared), 4, out["notes"])
        self.assertEqual(compared[:2], ["shadow_open_kept"] * 2)
        self.assertNotIn("Exotel", json.dumps(out["notes"]))


if __name__ == "__main__":
    unittest.main()
