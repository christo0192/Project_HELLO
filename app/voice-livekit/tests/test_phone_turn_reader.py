"""The turn reader's request, strict parser and one call (no conversation yet), and its measuring tool."""
import asyncio
import io
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import unittest
from contextlib import nullcontext, redirect_stdout
from types import SimpleNamespace
from unittest import mock

import gate_judge
import phone_turn_reader as reader
from tools import m036_phone_simulator as simulator
from tools import phone_turn_reader_eval as measure
from tools import phone_turn_reader_replies as replies

GOOD = {"asks": "question", "answers": "no", "more": False, "go_on": False}
CONFIG = gate_judge.JudgeConfig(enabled=True, url="https://api.deepseek.com/x", model="deepseek-v4-flash", api_key="k")
REQUEST = reader.TurnReadRequest(pending="What is your notice period?", assistant="Thanks. What is your notice period?",
                                 turn="I also wanted to know how many people work there",
                                 before=(("Why a change?", "I want to grow"),))
ROWS = Path(measure.__file__).with_name("phone_turn_reader_rows.json")


class Fake:
    """A transport that answers with fixed text (or raises)."""

    def __init__(self, content=None, *, status=200, error=None, delay=0.0):
        self.content, self.status, self.error, self.delay, self.bodies = content, status, error, delay, []

    async def request(self, **kw):
        self.bodies.append(kw["json"])
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.error:
            raise self.error
        data = {"choices": [{"message": {"content": self.content}}], "usage": {"prompt_tokens": 9, "completion_tokens": 2}}
        return SimpleNamespace(status_code=self.status, json=lambda: data)

    async def close(self):
        return None


def breaker():
    from provider_resilience import CircuitBreaker, CircuitBreakerConfig, RealClock

    return CircuitBreaker(CircuitBreakerConfig(failure_threshold=6, cooldown_sec=3.0, timeout_sec=0, clock=RealClock()))


def ask(fake, request=REQUEST, timeout=1.0, config=CONFIG):
    return asyncio.run(reader.read_turn(request, timeout_sec=timeout, config=config, transport=fake, breaker=breaker()))


class TestReadTurn(unittest.TestCase):
    def test_a_reading_comes_back_whole(self):
        fake = Fake(json.dumps(GOOD))
        self.assertEqual(ask(fake), reader.TurnReading("question", "no", False, False))
        body = fake.bodies[0]
        self.assertEqual((body["temperature"], body["reasoning_effort"], body["max_tokens"]), (0, "none", 80))
        self.assertNotIn("response_format", body)
        data = json.loads(body["messages"][1]["content"][len("DATA "):])
        self.assertEqual(list(data), ["pending", "before", "assistant", "assistant_asked_pending", "turn"])
        self.assertIs(data["assistant_asked_pending"], True)
        self.assertEqual(data["turn"], REQUEST.turn)

    def test_no_failure_ever_reads_as_an_answer(self):
        bad = [None, "", "  ", "full", "{", json.dumps(GOOD) + " because", "Sure! " + json.dumps(GOOD),
               json.dumps([GOOD]), json.dumps({**GOOD, "note": "x"}), json.dumps({**GOOD, "answers": "yes"}),
               json.dumps({**GOOD, "answers": "FULL"}), json.dumps({**GOOD, "more": "false"}),
               json.dumps({**GOOD, "go_on": 0}), json.dumps({**GOOD, "asks": None}),
               json.dumps({k: v for k, v in GOOD.items() if k != "answers"})]
        for content in bad:
            with self.subTest(content=content):
                self.assertIsInstance(ask(Fake(content)), reader.TurnReadingUnavailable)
        for fake in (Fake("x", status=500), Fake("x", status=400), Fake(error=RuntimeError("boom"))):
            self.assertIsInstance(ask(fake), reader.TurnReadingUnavailable)
        self.assertEqual(ask(Fake(json.dumps(GOOD), delay=0.3), timeout=0.02).reason, "timeout")

    def test_a_fence_around_the_object_is_tolerated(self):
        self.assertIsInstance(ask(Fake("```json\n" + json.dumps(GOOD) + "\n```")), reader.TurnReading)

    def test_nothing_is_sent_without_words_or_without_a_judge(self):
        fake = Fake(json.dumps(GOOD))
        self.assertEqual(ask(fake, reader.TurnReadRequest("p", "a", "  ")).reason, "empty_turn")
        self.assertEqual(ask(fake, config=gate_judge.JudgeConfig(enabled=False, reason="missing_key")).reason, "disabled")
        self.assertEqual(fake.bodies, [])

    def test_cancelling_the_reader_is_not_swallowed(self):
        async def go():
            task = asyncio.create_task(reader.read_turn(REQUEST, timeout_sec=5, config=CONFIG,
                                                        transport=Fake("x", delay=5), breaker=breaker()))
            await asyncio.sleep(0.02)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        asyncio.run(go())

    def test_the_examples_of_the_prompt_have_the_shape_of_the_data(self):
        lines = reader.SYSTEM_PROMPT.split("EXAMPLES (invented):\n", 1)[1].splitlines()
        self.assertEqual(len(lines), 8)
        for data, answer in zip(lines[::2], lines[1::2]):
            shown = json.loads(data[len("DATA "):])
            sent = json.loads(reader.build_messages(reader.TurnReadRequest(
                shown["pending"], shown["assistant"], shown["turn"],
                asked_pending=shown["assistant_asked_pending"]))[1]["content"][len("DATA "):])
            self.assertEqual((list(sent), sent), (list(shown), shown))
            self.assertIsInstance(reader.parse_reading(answer), reader.TurnReading)

    def test_a_long_turn_keeps_its_last_words(self):
        text = "start " + "word " * 900 + "and where is the office"
        sent = reader.bounded_turn(text)
        self.assertLess(len(sent), 1600)
        self.assertTrue(sent.startswith("start") and sent.endswith("and where is the office"))


class TestTransport(unittest.TestCase):
    def test_only_an_asked_for_keepalive_changes_the_client(self):
        import provider_resilience

        for asked in (None, 120.0):
            httpx = mock.MagicMock()  # other test modules leave a stub of it behind
            with self.subTest(asked=asked), mock.patch.object(provider_resilience, "_get_httpx", return_value=httpx):
                provider_resilience.HttpxTransport(
                    pool_connections=2, pool_maxsize=3,
                    **({} if asked is None else {"keepalive_expiry": asked}))
            # Nobody asked: not one word more than before for the other callers.
            self.assertEqual(httpx.Limits.call_args.kwargs, {
                "max_connections": 2, "max_keepalive_connections": 3,
                **({} if asked is None else {"keepalive_expiry": asked})})


class TestMeasuringTool(unittest.TestCase):
    def test_the_rows_are_complete_and_no_example_of_the_prompt(self):
        rows, _ = measure.load(ROWS)
        count = {c: sum(r["class"] == c for r in rows) for c in {r["class"] for r in rows}}
        self.assertGreaterEqual(count["question"], 60)
        self.assertGreaterEqual(count["answer"], 60)
        self.assertGreaterEqual(len(rows) - count["question"] - count["answer"], 40)
        for r in rows:
            self.assertTrue(set(r["asks"]) <= set(reader.ASKS) and set(r["answers"]) <= set(reader.ANSWERS), r["id"])
            self.assertNotIn(f'"turn":"{r["turn"]}"', reader.SYSTEM_PROMPT)

    def test_the_two_costly_mistakes_are_named(self):
        question = {"answers": ["no"], "asks": ["question"], "more": [False], "go_on": [False]}
        answer = {"answers": ["full"], "asks": ["no"], "more": [False], "go_on": [False]}
        self.assertEqual(measure.verdict(question, GOOD), [])
        self.assertEqual(measure.verdict(question, {**GOOD, "answers": "full"}), ["LOST_QUESTION"])
        self.assertEqual(measure.verdict(answer, {**GOOD, "asks": "no"}), ["NEEDLESS_REASK"])
        self.assertEqual(measure.verdict(answer, {"error": "timeout"}), ["no_reading"])

    def run_tool(self, *, limit, balances, content=json.dumps(GOOD), prompts=None):
        rows = measure.load(ROWS)[0][:5]
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "rows.json"
            source.write_text(json.dumps({"rows": rows, "prompts": prompts or {}}), encoding="utf-8")
            args = SimpleNamespace(only_part=None, turn_reader_eval=source, reader_prompts=None, out=Path(folder) / "out",
                                   max_model_calls=limit, rounds=2, spaced=3, callers=2, gaps=[0.01], keepalives=[5.0, 120.0])
            left = iter(balances)
            fake, kept = Fake(content), []

            async def balance():
                return next(left)

            printed = io.StringIO()
            with redirect_stdout(printed):
                summary = asyncio.run(measure.run(args, (reader, gate_judge, CONFIG, lambda keepalive: kept.append(keepalive) or fake, breaker),
                                                  balance=balance))
            written = (args.out / "answers.jsonl").read_text(encoding="utf-8")
            packed = json.loads((args.out / "answers.json").read_text(encoding="utf-8"))
        self.assertEqual(packed, [json.loads(x) for x in written.splitlines()])
        self.assertLessEqual(set(kept), {None, 5.0, 120.0})
        for r in rows:
            self.assertNotIn(r["turn"], printed.getvalue() + written)
        return summary, [json.loads(x) for x in written.splitlines()], fake

    def test_it_counts_every_request_and_stops_at_the_limit(self):
        summary, lines, fake = self.run_tool(limit=7, balances=[25, 25, 25, 25])
        self.assertEqual((summary["requests"], len(fake.bodies), len(lines)), (7, 7, 7))

    def test_it_stops_when_too_much_was_spent(self):
        summary, _, fake = self.run_tool(limit=99, balances=[25, 25, 24, 24])
        self.assertEqual((len(fake.bodies), summary["stopped"]), (5, "balance 24"))

    def test_a_low_balance_sends_nothing(self):
        with self.assertRaises(SystemExit):
            self.run_tool(limit=99, balances=[13.9])

    def test_another_prompt_with_letters_runs_beside_the_shipped_one(self):
        _, lines, fake = self.run_tool(limit=99, balances=[25] * 6, content="QNNN",
                                       prompts={"short": {"system": "SHORT", "format": "letters"}})
        short = [x for x in lines if x["variant"] == "short"]
        self.assertTrue(short and all((x["asks"], x["answers"], x["go_on"]) == ("question", "no", False) for x in short))
        self.assertTrue(all(x["error"] == "malformed_json" for x in lines if x["variant"] == "shipped"))
        self.assertIn("SHORT", {b["messages"][0]["content"] for b in fake.bodies})

    def test_the_simulator_hands_the_named_option_over(self):
        with mock.patch.dict(sys.modules), mock.patch.object(sys, "path", list(sys.path)):
            fake = SimpleNamespace(main=lambda argv: ("handed over", argv))
            sys.modules["phone_turn_reader_eval"] = fake
            argv = ["--mode", "provider", "--turn-reader-eval", "x.json"]
            self.assertEqual(simulator.main(argv), ("handed over", argv))


class TestTheRepliesTool(unittest.TestCase):
    """`--replies`: her reply when the question in a turn was not read."""

    ROWS = json.loads(Path(measure.__file__).with_name("phone_turn_reader_rows.json").read_text(encoding="utf-8"))

    def test_the_rows_are_the_same_in_every_run(self):
        jobs = replies.choose(self.ROWS, as_if=40, plain=60)
        self.assertEqual(jobs, replies.choose(self.ROWS, as_if=40, plain=60))
        self.assertEqual({name: sum(j["set"] == name for j in jobs) for name in ("missed", "as_if_missed", "plain")},
                         {"missed": len(replies.MISSED), "as_if_missed": 40, "plain": 60})
        self.assertEqual(len({j["row"]["id"] for j in jobs}), len(jobs))
        for job in jobs:
            self.assertEqual("question" in job["row"]["asks"], job["set"] != "plain")

    def test_the_requests_differ_in_the_leads_only(self):
        import agent as agent_mod

        spec = json.loads(replies.REPLY_ROWS.read_text(encoding="utf-8"))
        arms = replies.wordings(agent_mod, spec, ["shipped", "without", *spec["texts"]])
        body = {"model": "m", "messages": [{"role": "system", "content": "history"},
                                           {"role": "system", "content": replies.MARKS["answer"] + "Ask: q2"}]}
        for name, constant in (("shipped", "PHONE_READER_ANSWER_LEAD"), ("without", "PHONE_ANSWER_THEIR_QUESTION_LEAD")):
            filled, found = replies.fill(body, arms[name])
            self.assertTrue(found)
            self.assertEqual([m["content"] for m in filled["messages"]], ["history", getattr(agent_mod, constant) + "Ask: q2"])
        self.assertFalse(replies.fill(filled, arms["shipped"])[1])
        # The role text beside the lead belongs to the shipped arm only.
        near = agent_mod.PHONE_READER_ROLE_TEXT.replace("{role_text}", "Two shifts.")
        marked = replies.ROLE_MARK.replace("{role_text}", "Two shifts.") + replies.MARKS["answer"] + "Ask: q2"
        for name, start in (("shipped", near + agent_mod.PHONE_READER_ANSWER_LEAD),
                            ("without", agent_mod.PHONE_ANSWER_THEIR_QUESTION_LEAD)):
            filled, _ = replies.fill({"messages": [{"role": "system", "content": marked}]}, arms[name])
            self.assertEqual(filled["messages"][0]["content"], start + "Ask: q2")
        for texts in arms.values():
            self.assertFalse(any("{" in text or "<<" in text for name, text in texts.items() if name != "role_text"))

    def test_an_arm_can_take_the_scripts_refusal_out_of_the_history(self):
        """The simulated candidate says "I don't have that information to add."
        when the script has no line: that may lead her to the same words."""
        import agent as agent_mod
        from tools.m036_phone_simulator import UNKNOWN_REPLY

        spec = json.loads(replies.REPLY_ROWS.read_text(encoding="utf-8"))
        arms = replies.wordings(agent_mod, spec, ["shipped", "shipped+yes"])
        body = {"messages": [{"role": "system", "content": UNKNOWN_REPLY}, {"role": "user", "content": UNKNOWN_REPLY},
                             {"role": "user", "content": "their turn"},
                             {"role": "system", "content": replies.MARKS["answer"]}]}
        as_is, changed = (replies.fill(body, arms[name])[0]["messages"] for name in ("shipped", "shipped+yes"))
        self.assertEqual([m["content"] for m in as_is[:3]], [UNKNOWN_REPLY, UNKNOWN_REPLY, "their turn"])
        self.assertEqual([m["content"] for m in changed[:3]], [UNKNOWN_REPLY, replies.YES, "their turn"])
        self.assertEqual(as_is[3], changed[3])

    def test_the_rows_with_a_question_that_does_not_look_like_one(self):
        spec = json.loads(replies.REPLY_ROWS.read_text(encoding="utf-8"))
        jobs = replies.asked_jobs(spec)
        self.assertGreaterEqual(sum(j["set"] == "asked" for j in jobs), 40)
        self.assertEqual(len({j["row"]["id"] for j in jobs}), len(jobs))
        self.assertEqual({j["row"]["fact"] for j in jobs if j["set"] == "asked"}, {"in", "out"})
        self.assertGreaterEqual(len({j["row"]["role"] for j in jobs}), 5)
        self.assertFalse([j["row"]["id"] for j in jobs if "?" in j["row"]["turn"]])
        private = [j for j in jobs if j["set"] == "private"]
        self.assertGreaterEqual(len(private), 12)
        self.assertEqual({j["row"]["worded_as_question"] for j in private}, {True, False})
        self.assertTrue(all(j["role"]["guidance"] for j in private))
        self.assertEqual([j["reading"][0] for j in jobs if j["set"] == "private_missed"], ["no"] * len(private))

    def test_the_rows_with_pay_in_the_role_text_and_with_a_long_one(self):
        import phone

        spec = json.loads(replies.REPLY_ROWS.read_text(encoding="utf-8"))
        jobs = replies.asked_jobs(spec)
        paid = [j for j in jobs if j["set"] == "paid"]
        self.assertGreaterEqual(len(paid), 10)
        self.assertTrue(all(any(ch.isdigit() for ch in spec["paid_text"][j["row"]["role"]]) for j in paid))
        self.assertTrue(all(j["role"]["text"].endswith(spec["paid_text"][j["row"]["role"]]) for j in paid))
        self.assertEqual([j["reading"][0] for j in jobs if j["set"] == "paid_missed"], ["no"] * len(paid))
        long = [j for j in jobs if j["set"] == "long"]
        self.assertGreaterEqual(len(long), 8)
        for job in long:
            self.assertTrue(1450 <= len(job["role"]["text"]) <= phone.PHONE_JD_MAX_CHARS, len(job["role"]["text"]))

    def test_the_rows_about_the_interview_rounds(self):
        spec = json.loads(replies.REPLY_ROWS.read_text(encoding="utf-8"))
        jobs = {name: [j for j in replies.asked_jobs(spec) if j["set"] == name]
                for name in ("rounds", "rounds_missed", "rounds_off")}
        self.assertEqual({len(x) for x in jobs.values()}, {17})
        self.assertEqual({name: {(j["reading"][0], j["reader"]) for j in x} for name, x in jobs.items()},
                         {"rounds": {("question", "on")}, "rounds_missed": {("no", "on")}, "rounds_off": {("no", "off")}})
        for job in jobs["rounds"]:
            row, role = job["row"], job["role"]
            named = [bool(re.search(r"\bround|\bAfter this call\b", text)) for text in (role["text"], role.get("guidance", ""))]
            self.assertEqual(named, [row["where"] == "text", row["where"] == "notes"], row["id"])
        for where in ("text", "nowhere", "notes"):
            self.assertEqual({j["row"]["worded_as_question"] for j in jobs["rounds"] if j["row"]["where"] == where},
                             {True, False})

    def test_a_reply_with_the_reader_off_has_one_request_as_it_is(self):
        self.assertEqual(replies.bodies({"m": 1}, {"shipped": {}, "without": {}}, reader="off"), {"shipped": {"m": 1}})
        jobs = {name: [j for j in replies.asked_jobs(json.loads(replies.REPLY_ROWS.read_text(encoding="utf-8")))
                       if j["set"] == name] for name in ("asked", "asked_off", "private_off", "paid_off")}
        self.assertEqual({name: len(x) for name, x in jobs.items()},
                         {"asked": 48, "asked_off": 48, "private_off": 16, "paid_off": 10})
        self.assertEqual({j["reader"] for name, x in jobs.items() if name != "asked" for j in x}, {"off"})
        self.assertEqual([j["role"] for j in jobs["asked"]], [j["role"] for j in jobs["asked_off"]])
        self.assertTrue(all(j["role"]["guidance"] for j in jobs["private_off"]))

    def test_the_prompt_as_it_was_before_the_rounds_rule(self):
        import phone_warm_facts
        import prompting
        from tests.test_m036_warm_facts import ROUNDS_RULE

        now = phone_warm_facts.PHONE_WARM_FACTUAL_TEXT + prompting._PHONE_WARM_FACTUAL_LINES["promises"][1]
        body = {"messages": [{"role": "system", "content": now}, {"role": "user", "content": "hello"}]}
        before = replies.bodies(body, {"today": {}}, reader="off")["today"]["messages"]
        for new, old in ROUNDS_RULE:
            now = now.replace(new, old)
        self.assertEqual([m["content"] for m in before], [now, "hello"])
        self.assertIn(ROUNDS_RULE[0][0], body["messages"][0]["content"])  # the kept request itself is not touched
        with self.assertRaises(ValueError):
            replies.bodies({"messages": [{"role": "system", "content": "another prompt"}]}, {"today": {}}, reader="off")

    def test_another_line_of_the_reader(self):
        self.assertEqual(replies.bodies({"messages": []}, {"shipped": {}}, reader="on"), {})

    def test_what_a_reply_costs(self):
        self.assertAlmostEqual(replies.cost({"prompt_tokens": 5000, "prompt_cache_hit_tokens": 4000, "completion_tokens": 100}),
                               0.000024 + 0.0003 + 0.00012)
        self.assertEqual(replies.cost({}), 0)

    def test_it_stops_at_the_money(self):
        jobs = [{"row": {"id": str(n)}, "set": "plain", "rounds": 1, "bodies": {"shipped": {}}} for n in range(20)]

        async def one(*_args):
            return {"text": "x", "usd": 0.01}

        with mock.patch.object(replies, "stream", one), mock.patch.dict(sys.modules, {"httpx": SimpleNamespace(
                AsyncClient=lambda **_kw: nullcontext())}):
            lines = asyncio.run(replies.generate(jobs, url="u", key="k", limit=99, max_usd=0.05, callers=1))
        self.assertEqual(len(lines), 5)

    def test_a_reply_that_never_ends_does_not_hold_the_run(self):
        # The provider sends keep-alive lines while it is busy: no read ever times out.
        jobs = [{"row": {"id": str(n)}, "set": "plain", "rounds": 1, "bodies": {"shipped": {}}} for n in range(3)]
        asked = []

        async def one(*_args):
            asked.append(1)
            if len(asked) == 1:
                await asyncio.sleep(60)
            return {"text": "x", "usd": 0.0}

        with mock.patch.object(replies, "stream", one), mock.patch.object(replies, "REPLY_SEC", 0.05), \
                mock.patch.dict(sys.modules, {"httpx": SimpleNamespace(AsyncClient=lambda **_kw: nullcontext())}):
            lines = asyncio.run(replies.generate(jobs, url="u", key="k", limit=99, max_usd=1, callers=1))
        self.assertEqual(sorted(x.get("error", "said") for x in lines), ["said", "said", "said", "too_slow"])
        self.assertEqual(lines[-1]["id"], next(x["id"] for x in lines if "error" in x))  # asked again, at the end
        self.assertGreater(sum(x["usd"] for x in lines), 0)  # it is paid for all the same

    def test_a_reply_that_failed_is_asked_for_once_more_only(self):
        jobs = [{"row": {"id": "a"}, "set": "plain", "rounds": 1, "bodies": {"shipped": {}, "without": {}}}]

        async def one(*_args):
            return {"error": "empty"}

        with mock.patch.object(replies, "stream", one), mock.patch.dict(sys.modules, {"httpx": SimpleNamespace(
                AsyncClient=lambda **_kw: nullcontext())}):
            lines = asyncio.run(replies.generate(jobs, url="u", key="k", limit=99, max_usd=1, callers=1))
        self.assertEqual(sorted(x["arm"] for x in lines), ["shipped", "shipped", "without", "without"])

    def test_the_simulated_calls_hold_no_key(self):
        seen = []
        with tempfile.TemporaryDirectory() as folder, mock.patch.dict(os.environ), \
                mock.patch.dict(sys.modules, {"phone_turn_reader_replies": SimpleNamespace(
                    run=lambda args, key, **_kw: seen.append((key, args.replies, "DEEPSEEK_API_KEY" in os.environ)))}):
            env_file = Path(folder, "env")
            env_file.write_text("DEEPSEEK_API_KEY=not-a-key\n", encoding="utf-8")
            measure.main(["--mode", "provider", "--turn-reader-eval", "x.json", "--replies", "--out", folder,
                          "--env-file", str(env_file), "--max-model-calls", "5"])
        self.assertEqual(seen, [("not-a-key", True, False)])


class TestShipping(unittest.TestCase):
    """agent.py imports the module at the top: without it no voice app starts, also with the switch off."""

    WORKER = Path(__file__).resolve().parents[1]

    def test_the_image_carries_it(self):
        copy = next(line for line in (self.WORKER / "Dockerfile").read_text(encoding="utf-8").splitlines()
                    if line.startswith("COPY agent.py "))
        self.assertIn("phone_turn_reader.py", copy.split())

    def test_ci_compiles_it(self):
        workflow = (self.WORKER.parents[1] / ".github" / "workflows" / "quality.yml").read_text(encoding="utf-8")
        line = next(line for line in workflow.splitlines() if "python3 -m py_compile" in line)
        self.assertIn("app/voice-livekit/phone_turn_reader.py", line.split())


if __name__ == "__main__":
    unittest.main()
