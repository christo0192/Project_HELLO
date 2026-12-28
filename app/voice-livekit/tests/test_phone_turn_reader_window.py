"""One call's readings: the switch, the window that starts a reading on the final transcript, and what a reading means."""
import asyncio
import functools
import json
import os
import unittest
from types import SimpleNamespace
from unittest import mock

import phone_turn_reader as reader
from tests.gate_replay import VirtualClock, _VirtualTimeLoop
from tests.test_phone_turn_reader import CONFIG, Fake, breaker

NO = {"asks": "no", "answers": "no", "more": False, "go_on": False}
FULL = {**NO, "answers": "full"}
QUESTION = {**NO, "asks": "question"}
CTX = reader.TurnContext(key="notice", pending="What is your notice period?", assistant="What is your notice period?")


class Scripted(Fake):
    """Answers by what the turn contains; ``delay`` may be a function of it."""

    def __init__(self, answer, delay=0.0):
        super().__init__()
        self.answer, self.wait = answer, delay

    async def request(self, **kw):
        turn = json.loads(kw["json"]["messages"][1]["content"][len("DATA "):])["turn"]
        self.delay = self.wait(turn) if callable(self.wait) else self.wait
        self.content = json.dumps(self.answer(turn))
        return await super().request(**kw)


def on_virtual_time(test):
    """The loop's clock is the only clock: no test depends on the machine."""
    @functools.wraps(test)
    def run(self):
        with asyncio.Runner(loop_factory=lambda: _VirtualTimeLoop(VirtualClock())) as runner:
            runner.run(test(self))
    return run


def window(fake, context=lambda: CTX, late=None, **kw):
    kw.setdefault("mode", "on")
    kw.setdefault("clock", lambda: asyncio.get_running_loop().time())
    made = reader.TurnReaderWindow(config=CONFIG, transport=fake, breaker=breaker(), **kw)
    made.bind(context, late)
    return made


class TestSwitch(unittest.TestCase):
    def read(self, **env):
        with mock.patch.dict(os.environ, env, clear=False):
            for name in ("PHONE_TURN_READER", "PHONE_M036_BUNDLE", "PHONE_CANDIDATE_QNA_HOLD"):
                if name not in env:
                    os.environ.pop(name, None)
            return reader.mode()

    def test_off_unless_it_is_asked_for_by_name(self):
        ready = {"PHONE_M036_BUNDLE": "on", "PHONE_CANDIDATE_QNA_HOLD": "on"}
        self.assertEqual(self.read(**ready), "off")
        for value, wanted in (("on", "on"), (" ON ", "on"), ("shadow", "shadow"), ("off", "off"), ("true", "off"), ("", "off")):
            self.assertEqual(self.read(**ready, PHONE_TURN_READER=value), wanted, value)

    def test_it_needs_the_master_and_acting_needs_the_hold(self):
        self.assertEqual(self.read(PHONE_TURN_READER="on", PHONE_CANDIDATE_QNA_HOLD="on"), "off")
        self.assertEqual(self.read(PHONE_TURN_READER="on", PHONE_M036_BUNDLE="on"), "off")
        self.assertEqual(self.read(PHONE_TURN_READER="shadow", PHONE_M036_BUNDLE="on"), "shadow")


class TestWindow(unittest.TestCase):
    @on_virtual_time
    async def test_the_reading_started_on_the_final_is_the_one_used(self):
        fake = Scripted(lambda t: FULL)
        w = window(fake)
        w.on_final("Thirty days.")
        await asyncio.sleep(0.01)
        got = await w.verdict(CTX, "thirty days")  # the committed text differs in case and points only
        self.assertEqual((got.answers, len(fake.bodies), w.reused), ("full", 1, 1))

    @on_virtual_time
    async def test_an_older_verdict_never_reads_the_longer_turn(self):
        fake = Scripted(lambda t: FULL if t.endswith("days") else QUESTION, delay=lambda t: 0.0 if t.endswith("days") else 0.05)
        w = window(fake)
        w.on_final("thirty days")
        await asyncio.sleep(0.02)  # the first reading is there
        w.on_final("but is it from home")
        got = await w.verdict(CTX, "thirty days but is it from home")
        self.assertEqual((got.asks, got.answers), ("question", "no"))
        self.assertEqual(len(fake.bodies), 2)

    @on_virtual_time
    async def test_a_reading_in_flight_is_dropped_when_the_candidate_goes_on(self):
        seen = []
        fake = Scripted(lambda t: FULL, delay=0.05)
        w = window(fake, late=lambda *a: seen.append(a))
        w.on_final("thirty days")
        await asyncio.sleep(0.01)
        w.on_final("or so")
        got = await w.verdict(CTX, "thirty days or so")
        await asyncio.sleep(0.08)
        self.assertEqual((got.answers, seen, len(w._slots)), ("full", [], 1))

    @on_virtual_time
    async def test_another_question_never_gets_this_one_s_reading(self):
        fake = Scripted(lambda t: FULL)
        w = window(fake)
        w.on_final("thirty days")
        await asyncio.sleep(0.01)
        other = reader.TurnContext(key="pay", pending="What is your pay?", assistant="What is your pay?")
        await w.verdict(other, "thirty days")
        await w.verdict(reader.TurnContext(**{**CTX.__dict__, "asked_pending": False}), "thirty days")
        self.assertEqual(len(fake.bodies), 3)

    @on_virtual_time
    async def test_the_wait_is_bounded_and_the_late_reading_is_handed_over(self):
        late, notes = [], []
        fake = Scripted(lambda t: FULL, delay=0.6)
        w = window(fake, late=lambda c, t, r: late.append((c.key, t, r.answers)), wait_sec=0.05,
                   log=lambda category, **f: notes.append((category, f)))
        started = asyncio.get_running_loop().time()
        got = await w.verdict(CTX, "thirty days")
        self.assertAlmostEqual(asyncio.get_running_loop().time() - started, 0.05)
        self.assertEqual((got, w.missed), (reader.TurnReadingUnavailable("late"), 1))
        await asyncio.sleep(0.8)
        self.assertEqual(late, [("notice", "thirty days", "full")])
        self.assertEqual([c for c, _ in notes], ["unavailable", "late_read_no_full"])
        self.assertNotIn("thirty", json.dumps(notes))

    @on_virtual_time
    async def test_a_quick_failure_is_tried_once_more_a_second_one_is_not(self):
        class Flaky(Fake):
            async def request(self, **kw):
                self.content = "nonsense" if len(self.bodies) < self.bad else json.dumps(FULL)
                return await super().request(**kw)

        for bad, wanted in ((1, reader.TurnReading("no", "full", False, False)), (9, reader.TurnReadingUnavailable("malformed_json"))):
            fake = Flaky()
            fake.bad = bad
            self.assertEqual(await window(fake).verdict(CTX, "thirty days"), wanted)
            self.assertEqual(len(fake.bodies), 2)

    @on_virtual_time
    async def test_a_late_reading_survives_the_next_turn_and_settle_hands_nothing_over(self):
        late = []
        fake = Scripted(lambda t: FULL, delay=lambda t: 0.1 if t.endswith("days") else 0.0)
        w = window(fake, late=lambda c, t, r: late.append(t), wait_sec=0.02)
        await w.verdict(CTX, "thirty days")
        w.turn_committed()
        w.on_final("okay go ahead")
        await asyncio.sleep(0.12)
        self.assertEqual(late, ["thirty days"])
        got = await w.verdict(CTX, "sixty days", wait_sec=0.0, settle=True)
        self.assertEqual((got.reason, len(late), w.missed), ("late", 1, 1))

    @on_virtual_time
    async def test_after_close_no_request_goes_out(self):
        # The first try fails, the call ends, and the second try would have gone out.
        for close_at in (0.05, 0.1):
            fake = Fake(error=RuntimeError("down"), delay=0.1)
            w = window(fake)
            waiting = asyncio.ensure_future(w.verdict(CTX, "thirty days"))
            await asyncio.sleep(close_at)
            w.close()
            self.assertIsInstance(await waiting, reader.TurnReadingUnavailable)
            await asyncio.sleep(1)
            self.assertEqual((len(fake.bodies), w.sent, w._slots), (1, 1, []))
        self.assertIsNone(w._start(CTX, "thirty days"))

    @on_virtual_time
    async def test_the_warm_up_sends_one_request_without_a_word_of_the_call(self):
        fake = Fake("{")
        w = window(fake)
        await w.warm()
        (body,) = fake.bodies
        self.assertEqual((body["max_tokens"], body["messages"][0]["content"]), (1, reader.SYSTEM_PROMPT))
        self.assertEqual(len(w._slots), 0)
        await window(Fake(error=RuntimeError("down"))).warm()  # never raises
        off = Fake("{")
        await window(off, mode="off").warm()
        self.assertEqual(off.bodies, [])

    @on_virtual_time
    async def test_an_open_breaker_answers_at_once(self):
        fake = Fake(error=RuntimeError("down"))
        w = window(fake)
        for n in range(6):
            await w.verdict(CTX, "words %d" % n)
        sent = len(fake.bodies)
        got = await w.verdict(CTX, "thirty days")
        self.assertIsInstance(got, reader.TurnReadingUnavailable)
        self.assertLessEqual(len(fake.bodies), sent + 2)

    @on_virtual_time
    async def test_nothing_runs_when_off_closed_or_without_a_pending_question(self):
        fake = Scripted(lambda t: FULL)
        for w in (window(fake, mode="off"), window(fake, context=lambda: None)):
            w.on_final("thirty days")
        w = window(fake)
        w.close()
        w.on_final("thirty days")
        self.assertIsInstance(await w.verdict(CTX, "thirty days"), reader.TurnReadingUnavailable)
        self.assertEqual(fake.bodies, [])

    @on_virtual_time
    async def test_a_committed_turn_starts_a_new_one_and_a_split_turn_keeps_its_first_words(self):
        turns = []
        fake = Scripted(lambda t: turns.append(t) or FULL)
        prefix = {"value": ""}
        w = window(fake, context=lambda: reader.TurnContext(**{**CTX.__dict__, "prefix": prefix["value"]}))
        w.on_final("thirty days")
        w.turn_committed()
        prefix["value"] = "thirty days"
        w.on_final("is it from home")
        await asyncio.sleep(0.01)
        w.turn_committed()
        prefix["value"] = ""
        w.on_final("six lakhs")
        await asyncio.sleep(0.01)
        self.assertEqual(turns[-2:], ["thirty days is it from home", "six lakhs"])

    @on_virtual_time
    async def test_the_reader_has_its_own_breaker_and_its_own_connections(self):
        import gate_judge
        import phone
        import provider_resilience

        self.assertIsNot(reader._own_breaker(), gate_judge._gate_breaker())
        made = SimpleNamespace  # no httpx: other test modules leave a stub of it behind
        with mock.patch.object(provider_resilience, "HttpxTransport", made), \
                mock.patch.object(phone, "HttpxTransport", made), mock.patch.object(reader, "_TRANSPORT", None), \
                mock.patch.object(phone, "_PHONE_COVERAGE_TRANSPORT", None):
            own = reader._own_transport()
            self.assertIs(reader._own_transport(), own)
            self.assertIsNot(own, gate_judge._default_transport())
            self.assertEqual(own.keepalive_expiry, 120.0)

    @on_virtual_time
    async def test_connections_that_cannot_be_made_never_raise_into_the_call(self):
        w = window(None)
        with mock.patch.object(reader, "_own_transport", side_effect=AttributeError("synthetic")):
            for _ in range(2):  # the second time the failed reading is already there
                w.on_final("thirty days")
                w.prefetch(CTX, "thirty days")
                await asyncio.sleep(0.01)
                self.assertEqual(await w.verdict(CTX, "thirty days"), reader.TurnReadingUnavailable("internal_error"))
                self.assertIsNone(w.arrived(CTX, "thirty days"))
            await w.warm()


class TestMeaning(unittest.TestCase):
    """What a reading does to the pending question: the same in every phase of the call."""

    def test_only_an_answer_or_a_refusal_settles_the_question(self):
        # Part of an answer next to a question of theirs, or to "I have more to
        # ask", does not: a question about the same subject is easily taken for part of it.
        for answers in reader.ANSWERS:
            for asks in reader.ASKS:
                for more in (False, True):
                    for go_on in (False, True):
                        r = reader.TurnReading(asks, answers, more, go_on)
                        settled = answers in ("full", "declined") or (
                            answers == "partly" and asks != "question" and not more)
                        self.assertEqual(reader.turn_action(r) in ("answered", "declined"), settled, r)
                        self.assertEqual(reader.hold_action(r) in ("answered", "declined"), settled and not go_on, r)
                        self.assertEqual(reader.stamp_for(r) == "open", not settled, r)
                        if not settled and (asks == "question" or more):
                            # "there is more I want to ask" weighs as much as a question
                            self.assertIn(reader.turn_action(r), ("asked", "more"))
                            self.assertIn(reader.hold_action(r), ("asked", "more"))

    def test_in_a_hold_yes_belongs_to_the_check_line(self):
        self.assertEqual(reader.hold_action(reader.TurnReading("no", "full", False, True)), "go_on")
        self.assertEqual(reader.hold_action(reader.TurnReading("question", "no", False, True)), "asked")
        self.assertEqual(reader.hold_action(reader.TurnReading("no", "no", False, False)), "nothing")

    def test_nobody_read_it_is_never_an_answer(self):
        self.assertEqual(reader.stamp_for(reader.TurnReadingUnavailable("late")), "unread")
        self.assertEqual(reader.stamp_for(None), "unread")


if __name__ == "__main__":
    unittest.main()
