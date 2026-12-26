"""M065: another time, our missed call, a hand-over, and words still on the way.

Somebody who rings back mostly says why: "I saw a missed call, so I called
back". That is not a wish for another time; a real one counts only from the
person we asked for; and a stop counts from anybody, at every step.
"""

from __future__ import annotations

import asyncio
import re
import time
import types
import unittest
from unittest import mock

from tests import test_phone_inbound_gate as gate_case
from tests.test_phone_inbound_gate import CLOSED, CONSENT, DEFER, YES_LINE

import agent as agent_mod
import gate_judge
import phone
import phone_inbound as inbound

REPEAT = inbound.repeat_question_text("Priya")
BYE = inbound.DEFERRAL_GOODBYE_TEXT
WRONG = inbound.WRONG_PERSON_TEXT
FIRST = "Hello, I got a missed call from this number."
BUSY = gate_judge.INTENT_NOT_NOW_BUSY
legacy = agent_mod.classify_answer_text
read = inbound.inbound_reader(legacy)

#: Their call to us, or ours to them: never another time.
RETURNS = (
    "I'm calling back about a missed call from this number.",
    "I saw a missed call from this number, so I called back.",
    "I saw a missed call, so I thought I would call back.",
    "Just calling back to see what it was about.",
    "I was just returning your missed call.",
    "I'm just returning a missed call from this number.",
    "You called me earlier, so I am calling you back.",
    "I had a missed call from you, I was busy then.",
    "Mujhe missed call aaya tha, isliye call back kiya.",
    "Somebody called me, that's why I called back.",
    "I saw a missed call so I thought I'll call back.",
    "Haan hello, missed call aaya tha, main call back kar raha hoon.",
)
#: A real wish for another time, with or without the missed call.
LATER = (
    "Call me later please.",
    "Can you call me back?",
    "I'm driving, call me later.",
    "I saw a missed call, but I'm driving, please call me back in the evening.",
    "I'm calling back, but can you call me tomorrow?",
    "I will call back later, I'm in a meeting.",
    "Can I call you back in an hour?",
    "I'll call back.",
    "Yes. Not a good time, call me in the evening.",
    "She is at work, call after six.",
    "Yes, I'm available right now. But I'm a bit busy at the moment, could you call me tomorrow instead?",
)
NOW = ("Now is fine, please go ahead.", "No need to call back later, now is fine.", "I'm free now, go ahead.")


class Reader(unittest.TestCase):
    def test_a_returned_call_is_not_another_time(self):
        for text in RETURNS + NOW:
            with self.subTest(text=text):
                self.assertNotEqual(read(text), phone.CLASSIFY_CALLBACK_REQUESTED)
                self.assertNotEqual(read(text), phone.CLASSIFY_OPT_OUT)
                for busy in (False, True):
                    self.assertFalse(inbound.wants_another_time(
                        text, judged_busy=busy,
                        read_as_callback=read(text) == phone.CLASSIFY_CALLBACK_REQUESTED))

    def test_a_real_wish_still_is(self):
        for text in LATER:
            with self.subTest(text=text):
                self.assertEqual(read(text), phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_what_only_the_judge_hears_still_counts(self):
        for text in ("It's not a good moment.", "I had a missed call, but I'm in a meeting."):
            self.assertTrue(inbound.wants_another_time(text, read_as_callback=False, judged_busy=True))

    def test_a_cut_reply_is_never_consent(self):
        self.assertEqual(legacy("Yes."), phone.CLASSIFY_HUMAN)
        self.assertIsNone(read("Yes, I thought I would call back."))

    def test_the_shared_classifier_is_untouched(self):
        self.assertEqual(legacy(RETURNS[2]), phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_more_ways_to_say_stop(self):
        for text in ("Never call back.", "I don't want you to call me.", "I don't want any more calls from you.",
                     "Never call this number.", "Remove me from your list.", "Don't contact me again.",
                     "Stop ringing me.", "Leave me alone.", "Dont call me.", "Mujhe call mat karo.",
                     "Dobara phone mat karna.", "Is number pe call mat karna.", "Call karna band karo.",
                     "Please don't disturb me again."):
            with self.subTest(text=text):
                self.assertEqual(read(text), phone.CLASSIFY_OPT_OUT)
        for text in ("I don't want to miss your call.", "You never call me back.", "Never call me at night, okay?",
                     "Abhi call mat karo, baad mein karna.", "You didn't call me.", "Leave me a message.",
                     "I asked them not to call me at work.", "I don't want to take much time."):
            with self.subTest(text=text):
                self.assertNotEqual(read(text), phone.CLASSIFY_OPT_OUT)

    def test_a_dont_call_me_that_is_not_for_good(self):
        for text in ("Don't call me Priya, it's Priyanka.", "Don't call me ma'am, yes I'm Priya.",
                     "Don't call me, I am driving.", "Don't call me now, call later.", "Don't call me today."):
            with self.subTest(text=text):
                self.assertNotEqual(read(text), phone.CLASSIFY_OPT_OUT)
        self.assertEqual(read("Don't call me, I am driving."), phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertEqual(read("Don't call me now, call later."), phone.CLASSIFY_CALLBACK_REQUESTED)
        for text in ("Don't call me.", "Do not call me. I am busy.", "Don't call me, I'm on the DND list.", "Don't call me again, I am driving.", "Wrong number, stop calling.",
                     "Don't call me again, it's Vikram.", "Don't call me please, I am not Priya.",
                     "Don't call me ma'am, and stop calling me.", "Not interested. Don't call me again."):
            with self.subTest(text=text):
                self.assertEqual(read(text), phone.CLASSIFY_OPT_OUT)

    def test_who_hands_the_phone_over(self):
        for text in ("I'll give her the phone.", "Wait, I'm passing the phone to her", "I'll put her on.",
                     "Yes, hold on, let me get her.", "Ek minute, phone deta hoon."):
            self.assertTrue(inbound.hands_over_the_phone(text), text)
        for text in ("Yes, speaking.", "Give me a call later.", "She is not here, call later.", "I'll call her later.",
                     "You gave me a call on this phone.", "No, I am her mother."):
            self.assertFalse(inbound.hands_over_the_phone(text), text)


class NameStep(unittest.IsolatedAsyncioTestCase):
    async def run_gate(self, *replies, **kw):
        self.case = gate_case.InboundGate()
        kw.setdefault("verdicts", ["unclear"] * 5)
        result = await self.case.gate([FIRST, *replies], **kw)
        self.said = self.case.h.spoken[1:]
        return result

    def scheduled(self):
        return self.case.client.bookings or any("callback" in line or "What day" in line for line in self.said)

    async def test_nothing_is_arranged_with_somebody_we_do_not_know(self):
        cases = (
            ("She is at work, call after six.", WRONG),
            ("She is not here, call later.", WRONG), ("No, I am her mother. What is this call about?", WRONG),
            ("I'm her brother, call tomorrow at six.", WRONG),
            ("Call me later.", BYE),
        )
        for reply, last in cases:
            for judge in (None, {reply: BUSY}, {reply: gate_judge.INTENT_UNCLEAR}):
                with self.subTest(reply=reply, judge=judge):
                    await self.run_gate(reply, "Tomorrow at six.", "Yes, that works.", judge=judge)
                    self.assertEqual(self.said, [CLOSED, last])
                    self.assertFalse(self.scheduled())
                    self.assertNotEqual(self.case.client.kw(DEFER)[0].get("inbound_deferral"), "busy")

    async def test_a_time_from_somebody_unknown_is_never_booked(self):
        for reply, said in (("Call in the evening, around six.", [CLOSED, BYE]),
                            ("Around six in the evening.", [CLOSED, REPEAT, BYE])):
            for judge in (None, {reply: BUSY}):
                with self.subTest(reply=reply, judge=judge):
                    await self.run_gate(reply, "Tomorrow at six.", "Yes, that works.", judge=judge)
                    self.assertEqual(self.said, said)
                    self.assertFalse(self.scheduled())

    async def test_yes_with_a_missed_call_goes_on(self):
        for reply in ("Yes, this is Priya. I saw a missed call from this number and wanted to check.",
                      "Yes, this is Priya. I'm calling back about the missed call.",
                      "Yes, I'm Priya. I saw a missed call from your number and wanted to check what it was about.",
                      "Yes, this is Priya. I saw a missed call from this number, so I called back.",
                      "Haan ji, main Priya bol rahi hoon, aapne mujhe call kiya tha?",
                      "Haan ji, main Priya bol rahi hoon. Aapne mujhe call kiya tha, toh wapas call kar rahi hoon.",
                      "Yes, this is Priya. Were you calling me?", "This is Priya. I saw a missed call on my phone.",
                      "Yes, this is Priya. Now is fine, please go ahead."):
            for judge in (None, {reply: BUSY}, {reply: gate_judge.INTENT_QUESTION}, {reply: gate_judge.INTENT_IDENTITY_CONFIRMED}):
                with self.subTest(reply=reply, judge=judge):
                    await self.run_gate(reply, judge=judge)
                    self.assertEqual(self.said[:3], [CLOSED, YES_LINE, CONSENT])

    async def test_their_name_with_a_question_is_a_yes(self):
        reply = "Yes, this is Priya. Who is this?"
        for judge in (None, {reply: gate_judge.INTENT_QUESTION}, {reply: gate_judge.INTENT_IDENTITY_CONFIRMED}):
            await self.run_gate(reply, judge=judge)
            self.assertEqual(self.said[:3], [CLOSED, YES_LINE, CONSENT])

    async def test_yes_but_later_passes_the_name_and_is_honoured_before_the_recording_notice(self):
        for reply in ("Yes, this is Priya. I'm driving, call me later.", "Yes. Not a good time, call me in the evening.",
                      "Yes. Can you call me later?"):
            for judge in (None, {reply: BUSY}, {reply: gate_judge.INTENT_IDENTITY_CONFIRMED}):
                with self.subTest(reply=reply, judge=judge):
                    await self.run_gate(reply, judge=judge)
                    self.assertEqual(self.case.client.kw(DEFER)[0].get("inbound_deferral"), "busy")
                    self.assertNotIn(CONSENT, self.said)
                    self.assertNotIn(YES_LINE, self.said)

    async def test_a_wish_from_the_first_reply_is_dropped_when_now_is_fine(self):
        case = gate_case.InboundGate()
        await case.gate(["I'm driving, call me later.", "Yes, this is Priya. Now is fine, go ahead."],
                        verdicts=["unclear"] * 3)
        self.assertEqual(case.h.spoken[1:4], [CLOSED, YES_LINE, CONSENT])

    async def test_a_stop_wins_over_everything_the_judge_hears(self):
        for reply in ("No, this isn't Priya. Please stop calling this number.",
                      "Sorry, I can't talk about any job right now. Please don't call me on this number again.",
                      "Actually, I'd like you to stop calling this number. Please don't call me again.",
                      "I'm her mother. Don't call here again."):
            for intent in (None, gate_judge.INTENT_WRONG_PERSON, BUSY, gate_judge.INTENT_END_CALL):
                for replies in ((reply,), ("Who is this?", reply), ("I'll give her the phone.", reply)):
                    with self.subTest(reply=reply, intent=intent, replies=replies):
                        result = await self.run_gate(*replies, judge={reply: intent})
                        self.assertEqual(result.outcome, phone.CLASSIFY_OPT_OUT)
                        self.assertEqual(self.said[-1], phone.PHONE_OPT_OUT_TEXT)
                    case = gate_case.InboundGate()
                    result = await case.gate([reply], judge={reply: intent})
                    self.assertEqual(result.outcome, phone.CLASSIFY_OPT_OUT)

    async def test_a_wrong_number_with_another_name_is_the_wrong_person(self):
        reply = "No, wrong number, this is Vikram."
        for judge in (None, {reply: BUSY}, {reply: gate_judge.INTENT_WRONG_PERSON}):
            await self.run_gate(reply, judge=judge)
            self.assertEqual(self.said, [CLOSED, WRONG])

    async def test_a_hand_over_waits_for_the_new_voice_then_asks_once(self):
        hand = "Yes, hold on, I'll give her the phone."
        for heard in ("Hello?", "Hello, yes?", ""):
            for judge in (None, {hand: gate_judge.INTENT_IDENTITY_CONFIRMED}, {hand: BUSY}):
                with self.subTest(heard=heard, judge=judge):
                    replies = (hand, heard, "Yes, speaking.") if heard else (hand, "", "", "Yes, speaking.")
                    await self.run_gate(*replies, judge=judge)
                    self.assertEqual(self.said[:4], [CLOSED, REPEAT, YES_LINE, CONSENT])
        await self.run_gate(hand, "Hello?", "Who is this?", "Yes.")
        self.assertEqual(self.said, [CLOSED, REPEAT, BYE])


class Consent(unittest.IsolatedAsyncioTestCase):
    async def read(self, *replies, inbound_call=True):
        turns: asyncio.Queue = asyncio.Queue()
        for reply in replies:
            turns.put_nowait(reply)
        spoken = []

        async def say(text):
            spoken.append(text)
        return await agent_mod._classify_phone_answer(
            turns, say, answer_timeout_sec=0.05, bot_line=lambda: CONSENT, inbound=inbound_call)

    async def test_the_same_reading_at_the_recording_question(self):
        self.assertEqual(await self.read("I just wanted to call back.", "Yes."), phone.CLASSIFY_HUMAN)
        self.assertEqual(await self.read("Wrong number, stop calling me."), phone.CLASSIFY_OPT_OUT)
        self.assertEqual(await self.read("I'm driving, call me later."), phone.CLASSIFY_CALLBACK_REQUESTED)

    async def test_outbound_reads_as_before(self):
        self.assertEqual(await self.read("I just wanted to call back.", "Yes.", inbound_call=False),
                         phone.CLASSIFY_CALLBACK_REQUESTED)


class AStopOrAName(unittest.IsolatedAsyncioTestCase):
    """A name correction is never a stop; a clear stop wins over any judge."""

    NAMES = ("Don't call me Priya, it's Priyanka.", "Please don't call me madam, I'm Priya.",
             "Don't call me ma'am, just Priya.", "Do not call me Mrs Priya, call me Priya.")
    STOPS = ("Stop calling me.", "No, this isn't Priya. Please stop calling this number.",
             "Wrong number, don't call here again.", "Don't call me Priya, just stop calling me.")
    JUDGES = (None, gate_judge.INTENT_UNCLEAR, gate_judge.INTENT_IDENTITY_CONFIRMED, gate_judge.INTENT_WRONG_PERSON,
              gate_judge.INTENT_QUESTION, BUSY)

    async def test_at_the_name_step(self):
        for replies, stop in [(s, False) for s in self.NAMES] + [(s, True) for s in self.STOPS]:
            for before in ([], ["Hello?"]):
                for judge in self.JUDGES:
                    with self.subTest(reply=replies, before=before, judge=judge):
                        case = gate_case.InboundGate()
                        await case.gate([*before, replies], judge={replies: judge}, verdicts=["unclear"] * 3)
                        self.assertEqual("candidate.opt_out" in case.client.names(), stop)

    def test_in_the_reader_of_the_other_steps(self):
        for text in self.NAMES:
            self.assertNotEqual(read(text), phone.CLASSIFY_OPT_OUT, text)
            self.assertNotEqual(phone.classify_inbound_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT, text)
        for text in self.STOPS:
            self.assertEqual(read(text), phone.CLASSIFY_OPT_OUT, text)


#: Ends the call at once, or asks "stop here, or carry on?" first.
HEARD = (phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE)


class AStopDuringTheQuestions(unittest.TestCase):
    """An order to stop counts in an answer of any length, with a reason or a
    "not interested" next to it; an answer about other people's stops does not."""

    STOPS = (
        "Actually, please don't call me again on this number. I'm not interested anymore, so stop calling.",
        "Look, I have told your people before, stop calling me on this number.",
        "Main interested nahi hoon, mujhe dobara call mat karna.",
        "Sorry, I have changed my mind, please do not call me again on this number.",
        "I don't want this job, and I don't want any more calls from you.",
        "Please don't call me again. I have a job now and my customers are waiting, I'm busy.",
        "They keep calling me every day. Stop calling me.",
        "Can you please stop calling me?",
        "Please tell your team to stop calling me, I am not interested.",
        "You people call me every day, stop calling me.",
        "If you call me again I will complain. Don't call me again.",
        "Mera number hata do, main interested nahi hoon.",
        "I told you to remove my number.",
        "Quit calling me, I have told you.",
        "Will you people stop calling me?",
        "Aap log baar baar call karte ho, please call band karo.",
        "I am happy in my job and I don't want any more calls from your company, please.",
        "Please leave me alone, I have a job already and I am not looking.",
        "I already have an offer in hand, so stop bothering me every day.",
        "How many times do I have to tell you, stop calling me.",
        "They are my employer now and they don't allow it, so please don't call me again.",
        "I have ten years in sales and I am happy where I am, so please stop calling me.",
    )
    ANSWERS = (
        "When a customer says stop calling me, I take them off my list.",
        "The customer said stop calling me, so I noted it down.",
        "I stop calling a lead after five tries.",
        "If there is no answer I don't call back.",
        "I do not call again after three tries.",
        "Then I block that number.",
        "Customer ko call mat karo, that was the rule.",
        "Unko dobara call mat karna, manager ne bola tha.",
        "I usually stop the calls at six.",
        "We don't want any more calls than eighty a day.",
        "My manager told me to stop calling on Sundays.",
        "Someone told me, don't call here again, and I apologised.",
        "Do you want me to stop calling?",
        "I quit calling jobs because I wanted field sales.",
        "I have quit calling completely.",
        "Don't call me an expert, I am still learning.",
        "Main roz sau call karta tha, phir call band kar diya.",
        "Leave me alone with a target and I will do it.",
        "My manager would leave me alone and let me work.",
        "I don't want such calls to go to waste, so I follow up.",
        "I do not want these calls to be only scripts, I want to listen.",
        "Stop texting and start calling, that was our motto.",
        "I left my calling job. I quit calling after two years.",
        "My last boss kept calling me at night, so I told him stop calling me.",
        "I told them to stop calling me and then I reported the number.",
        "I asked the vendor to stop calling me.",
        "He was rude. Do not call me, that was his answer.",
        "Woh bolte the ki dobara call mat karna.",
    )

    #: What another person said, in a story of three and more sentences.
    STORIES = (
        "A customer got very angry. He was rude to me. Don't call me again. I was shocked.",
        "One lady picked up. She was busy. Stop calling me. So I marked her as not interested.",
        "The customer got angry. Stop calling me, he said. So I took him off.",
        "A client once shouted. Don't call me again. I said sorry and removed the number.",
        "I had a difficult client last year. It was very late in the evening. Please stop calling me. "
        "I apologised and called the next day.",
        "One person was very upset. You people keep calling. Remove my number. I stayed calm and removed it.",
        "Ek customer bahut gussa ho gaya. Usne phone kaat diya. Dobara call mat karna. Maine sorry bola.",
        "Ek lady ne phone uthaya. Woh busy thi. Mujhe call mat karo. Phir maine note kar liya.",
        "A customer called me at night. He was drunk. Stop calling me. I reported it.",
        "Not interested, don't call me again. That is what I hear every day.",
        "Don't call me again. This I hear ten times a day.",
        "Stop calling me. That was the first thing the parent said.",
        "Remove my number. That's the usual objection.",
        "Mujhe call mat karo. Yeh main roz sunta hoon.",
        "I spoke to one customer. She was polite at first.\nThen it changed. Don't call this number again.",
    )
    #: Their own order behind such a story, or beside a word about customers.
    OWN = (
        "A customer got angry once. He was rude. Anyway, I am not interested in this job. Please stop calling me.",
        "I handled customers for five years. Please stop calling me.",
        "I handled customers for five years. I am settled. Please don't call me again.",
        "One customer complained about me. You people keep calling me at work. Stop calling me.",
        "My wife is upset with these calls. She gets angry. Please stop calling me.",
        "Ek customer gussa ho gaya tha. Aap log roz phone karte ho. Mujhe call mat karo.",
        "I am the person you keep calling. Stop calling me.",
        "One guy called me this morning. I told him I am not interested. Please stop calling me.",
        "Somebody calls me every day from this number. Stop calling me.",
        "A lady called me yesterday. She was from your side. Please stop calling me.",
        "Some people from HR spoke to me. They were rude. Stop calling me.",
        "I had a good interview with one person. Then nobody replied. I am fed up. Stop calling me.",
        "I worked for a client in Pune. They closed. Now I have a new role. Stop calling me.",
        "Koi mujhe roz call karta hai. Main busy hoon. Mujhe call mat karo.",
        "Stop calling me. I told you people last week.",
        "Stop calling me. That is my final word.",
        "Don't call me again. This is the third time.",
        "Don't call me again. That is what I told you last week.",
        "Please stop calling me. I had a customer on the other line.",
    )

    def test_a_story_is_not_their_own_order(self):
        for text in self.STORIES:
            with self.subTest(text=text):
                self.assertNotEqual(phone.classify_inbound_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)

    def test_their_own_order_beside_a_story_counts(self):
        for text in self.OWN:
            with self.subTest(text=text):
                self.assertIn(phone.classify_inbound_midcall_withdrawal(text), HEARD)

    def test_an_order_counts(self):
        for text in self.STOPS:
            with self.subTest(text=text):
                self.assertIn(phone.classify_inbound_midcall_withdrawal(text), HEARD)

    def test_an_answer_stays_an_answer(self):
        for text in self.ANSWERS:
            with self.subTest(text=text):
                self.assertNotEqual(phone.classify_inbound_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)


class LongInput(unittest.TestCase):
    """Every pattern of the module runs on the event loop: long turns made of
    its own words must not make it slow."""

    def test_no_pattern_is_slow(self):
        for name, pattern in sorted(vars(inbound).items()):
            if not isinstance(pattern, re.Pattern):
                continue
            words = re.findall(r"[a-z']{2,}|[ai]\b", re.sub(r"\\\\[a-zA-Z]", " ", pattern.pattern.lower())) or ["call"]
            singles = [" ".join([word] * 200) for word in dict.fromkeys(words)]
            mixed = [" ".join((words * 200)[at:at + size]) for size in (40, 200) for at in range(0, min(len(words), 40), 3)]
            for text in singles + mixed:
                for probe in (text, text + " x9", "i " + text + "!"):
                    started = time.perf_counter()
                    pattern.search(probe)
                    pattern.fullmatch(probe)
                    taken = time.perf_counter() - started
                    if taken > 0.05:  # once more: the machine may have been busy
                        started = time.perf_counter()
                        pattern.search(probe)
                        pattern.fullmatch(probe)
                        taken = time.perf_counter() - started
                    self.assertLess(taken, 0.05, (name, probe[:80]))

    def test_the_readers_are_not_slow_either(self):
        chunks = ("i will just always never then simply also ", "please please no yes just and but so ",
                  "a customer said he was angry stop calling me and ", "haan ji yes no nahi abhi baat karo ",
                  "now only now please abhi hi ", "i told you people to stop calling me. ", "don't want any more such calls ")
        for chunk in chunks:
            for size in (40, 200):
                text = " ".join((chunk * 200).split()[:size])
                for reader in (phone.classify_inbound_midcall_withdrawal, inbound.takes_the_call_now,
                               inbound.asks_to_stop_calls, inbound.says_now_is_fine,
                               lambda said: inbound.read_identity_reply(said, "Priya", asked_again=True),
                               lambda said: inbound.read_caller_name(said, "Priya"),
                               lambda said: inbound.wants_another_time(said, read_as_callback=False, judged_busy=True)):
                    best = min(self.timed(reader, text) for _ in range(2))
                    self.assertLess(best, 0.05, (reader, text[:60]))

    @staticmethod
    def timed(reader, text):
        started = time.perf_counter()
        reader(text)
        return time.perf_counter() - started


class WordsOnTheWay(unittest.IsolatedAsyncioTestCase):
    """The window stays open between the end of speech and its transcript."""

    async def read(self, *, speech_ends=None, words_at=None, window=0.2, on=True, open_finals=False, hard=2.0):
        loop, turns = asyncio.get_running_loop(), asyncio.Queue()
        start = loop.time()
        capture = types.SimpleNamespace(has_open_finals=open_finals)
        state = {} if speech_ends is None else {"ended_mono": start + speech_ends}
        if words_at is not None:
            loop.call_later(words_at, turns.put_nowait, "Please stop calling me.")
        extra = {"words_pending": lambda: agent_mod._inbound_words_pending(state, capture, loop.time())} if on else {}
        with mock.patch.object(agent_mod, "INBOUND_FINAL_WAIT_SEC", 0.6), \
                mock.patch.object(agent_mod, "_INBOUND_FINAL_POLL_SEC", 0.05):
            text = await agent_mod._read_fresh_turn(
                turns, lambda: None, window, speaking=lambda: False, hard_timeout_sec=hard, **extra)
        return text, loop.time() - start

    async def test_a_reply_whose_transcript_is_late_is_heard(self):
        self.assertEqual((await self.read(speech_ends=0.15, words_at=0.45))[0], "Please stop calling me.")
        self.assertEqual((await self.read(open_finals=True, words_at=0.45))[0], "Please stop calling me.")

    async def test_a_stop_spoken_over_our_own_line_is_not_skipped(self):
        turns: asyncio.Queue = asyncio.Queue()
        for item in (("Hello?", 1_000), ("Please stop calling me.", 1_500), ("Yes.", 5_000)):
            turns.put_nowait(item)
        stop = agent_mod._inbound_stop_heard
        self.assertEqual(await agent_mod._read_fresh_turn(turns, lambda: 4_000, 0.1, stop_heard=stop),
                         "Please stop calling me.")
        self.assertEqual(await agent_mod._read_fresh_turn(turns, lambda: 4_000, 0.1, stop_heard=stop), "Yes.")

    async def test_silence_gets_todays_timing(self):
        text, took = await self.read()
        self.assertEqual(text, "")
        self.assertLess(took, 0.45)
        self.assertLess((await self.read(speech_ends=-5.0))[1], 0.45)

    async def test_words_that_end_at_the_hard_cap_are_still_heard(self):
        self.assertEqual((await self.read(speech_ends=0.15, words_at=0.45, hard=0.2))[0], "Please stop calling me.")

    async def test_it_ends_after_the_bound_whatever_the_capture_says(self):
        text, took = await self.read(speech_ends=0.15)
        self.assertEqual(text, "")
        self.assertLess(took, 1.3)
        self.assertLess((await self.read(open_finals=True, hard=0.5))[1], 1.6)

    async def test_without_it_the_reader_is_as_before(self):
        self.assertEqual((await self.read(speech_ends=0.15, words_at=0.45, on=False))[0], "")


if __name__ == "__main__":
    unittest.main()
