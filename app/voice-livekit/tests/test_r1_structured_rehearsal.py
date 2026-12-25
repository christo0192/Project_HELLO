"""The structured rehearsal harness runs whole interviews offline (``rehearsal.structured_run``).

A smoke test for CI: one short structured interview runs end to end on the real
``R1StructuredInterview`` with the offline stand-in model (``rehearsal.structured_fake``) and a
scripted candidate (``rehearsal.structured_personas``), on the virtual clock.  No network, no key.
A second interview takes the must-have path: a clear fail, read back, confirmed, the main interview
skipped, the closing reached.
"""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from rehearsal import vloop  # noqa: E402
from rehearsal.structured_bots import all_bots, apply_prepared  # noqa: E402
from rehearsal.structured_personas import PERSONAS  # noqa: E402
from rehearsal.structured_run import RunSpec, run_interview, transcript_text  # noqa: E402
from tests.test_r1_core import setUpModule, tearDownModule  # noqa: E402,F401 - quiet logger

ROLE_PLAY_WORDS = ("mock call", "role-play", "role play", "learner", "program advisor")


def _run(bot_key: str, persona_key: str) -> dict:
    bots = all_bots()
    bot = bots[bot_key]
    apply_prepared(bot, None)
    return vloop.run_virtual(run_interview(RunSpec(bot_key, persona_key), bot, PERSONAS[persona_key]))


def _lexy(record: dict) -> list[str]:
    return [row["text"] for row in record["rows"] if row["speaker"] == "bot"]


class TestAWholeShortInterview(unittest.TestCase):
    record: dict = {}

    @classmethod
    def setUpClass(cls) -> None:
        cls.record = _run("support", "strong")

    def test_it_ends_normally_inside_the_limit(self) -> None:
        record = self.record
        self.assertIsNone(record["error"], record["error"])
        self.assertEqual(record["outcome"], "complete")
        self.assertEqual(record["end_reason"], "completed")
        # No time pressure (rulings R1.13): the gate is the safety stop plus the closing, not max_minutes.
        self.assertEqual(record["header"]["limit_seconds"], 3600 + 45)
        self.assertLessEqual(record["interview_seconds"], record["header"]["limit_seconds"])

    def test_every_topic_is_asked_and_the_closing_is_reached(self) -> None:
        markers = [line["marker"] for line in self.record["lexy_lines"]]
        self.assertEqual(markers.count("S-FIRST-ASK"), 3, markers)  # two core topics and the closing topic
        self.assertIn("S-AGENDA", markers)
        self.assertEqual(sum(1 for m in markers if m.startswith("L-CLOSE")), 1, markers)
        phases = [item["phase"] for item in self.record["phase_trace"]]
        for phase in ("opening", "core", "wrapup", "closing"):
            self.assertIn(phase, phases)

    def test_lexy_never_speaks_a_role_play_line(self) -> None:
        for text in _lexy(self.record):
            low = text.lower()
            for word in ROLE_PLAY_WORDS:
                self.assertNotIn(word, low, text)

    def test_the_final_ledger_is_posted_and_rates_the_core(self) -> None:
        finals = [post for post in self.record["ledger_posts"] if post["final"]]
        self.assertEqual(len(finals), 1)
        ledger = finals[0]["ledger"]
        self.assertTrue(ledger["rated_part_reached"])
        core = [topic for topic in ledger["topics"] if topic["block"] == "core"]
        self.assertTrue(core)
        for topic in core:
            self.assertIn(topic["status"], ("covered", "partial"), topic)

    def test_every_model_worded_line_went_through_the_guard(self) -> None:
        worded = {line["text"] for line in self.record["lexy_lines"] if line["marker"].startswith("S-MODEL-")}
        kept = {entry["kept"] for entry in self.record["guard"] if entry["kept"]}
        self.assertTrue(worded <= kept | {line["text"] for line in self.record["lexy_lines"]
                                          if line["marker"] == "S-MODEL-REACT"}, worded - kept)
        for entry in self.record["guard"]:
            if entry["kept"]:
                self.assertTrue(entry["kept"].endswith("?"), entry)

    def test_the_transcript_renders(self) -> None:
        text = transcript_text(self.record)
        self.assertIn("LEXY", text)
        self.assertIn("CAND", text)


class TestAMustHaveFail(unittest.TestCase):
    def test_a_confirmed_fail_skips_the_main_interview_and_still_closes(self) -> None:
        record = _run("ai", "must_fail")
        self.assertIsNone(record["error"], record["error"])
        markers = [line["marker"] for line in record["lexy_lines"]]
        self.assertIn("S-CONFIRM-HEARD", markers)
        self.assertIn("S-GATE-END", markers)
        self.assertEqual(sum(1 for m in markers if m.startswith("L-CLOSE")), 1, markers)
        ledger = record["final_ledger"]
        self.assertEqual(ledger["gate"]["status"], "failed")
        self.assertTrue(ledger["gate"]["confirmed"])
        statuses = {topic["status"] for topic in ledger["topics"] if topic["block"] == "core"}
        self.assertEqual(statuses, {"skipped_gate"})
        for text in [row["text"] for row in record["rows"] if row["speaker"] == "bot"]:
            self.assertNotIn("fail", text.lower(), text)


class _FakeChat:
    """A production-client double: ``chat(chat_ctx=...)`` streams the stand-in model's answer."""

    def __init__(self, model) -> None:
        self.model = model

    def chat(self, *, chat_ctx):
        model = self.model

        class _Stream:
            async def __aenter__(self):
                messages = [{"role": item.role, "content": item.text_content} for item in chat_ctx.items]
                kind = model_kind(messages)
                n = model._count(kind)
                from rehearsal.structured_fake import FakeCall

                self.text = model._text(kind, messages, n, FakeCall(kind, 0.0))
                return self

            async def __aexit__(self, *_exc):
                return None

            def __aiter__(self):
                from types import SimpleNamespace

                async def gen():
                    yield SimpleNamespace(delta=SimpleNamespace(content=self.text), usage=None)

                return gen()

        return _Stream()


def model_kind(messages):
    from rehearsal.structured_fake import call_kind

    return call_kind(messages)


class _FakeCandidateClient:
    def __init__(self) -> None:
        self.calls = 0

    async def complete(self, messages, **_kwargs):
        from types import SimpleNamespace

        self.calls += 1
        reference = messages[-1]["content"].split("(the substance to give): ", 1)[1].split("\n", 1)[0]
        return SimpleNamespace(text=f"Well, {reference}")


class TestTheLiveWiringOffline(unittest.TestCase):
    """``--live`` builds Lexy's clients through ``build_r1_llm``'s signature and words the
    candidate's answers with a model; here both are doubles, so nothing leaves the machine."""

    def test_an_interview_runs_on_the_live_classes(self) -> None:
        from rehearsal.llm import Ledger
        from rehearsal.structured_fake import FakeLexyModel
        from rehearsal.structured_live import LiveCandidate, LiveLexyModel

        stand_in = FakeLexyModel("live-wiring")
        built: list[tuple[float, int]] = []

        def build(_env, *, temperature, max_tokens):
            built.append((temperature, max_tokens))
            return _FakeChat(stand_in)

        env = {"DEEPSEEK_API_KEY": "test-only-not-a-key"}
        ledger = Ledger()
        client = _FakeCandidateClient()
        candidate = LiveCandidate(env, ledger, client=client)
        bots = all_bots()
        bot = bots["support"]
        apply_prepared(bot, None)
        record = vloop.run_virtual(run_interview(
            RunSpec("support", "strong"), bot, PERSONAS["strong"],
            model_factory=lambda _bot, _seed: LiveLexyModel(env, ledger, build=build),
            candidate_model=candidate, model_label="live (test doubles)",
        ))
        self.assertIsNone(record["error"], record["error"])
        self.assertEqual(record["outcome"], "complete")
        self.assertTrue(record["header"]["real_model"])
        self.assertIn((0.0, 160), built)  # the judge client
        self.assertGreater(client.calls, 0)
        worded = [t for t in record["candidate_turns"] if t.get("text", "") and t["text"].startswith("Well, ")]
        self.assertTrue(worded)
        dumped = json.dumps(record)
        self.assertNotIn("test-only-not-a-key", dumped)

    def test_the_env_file_reader_keeps_only_the_live_names(self) -> None:
        import tempfile

        from rehearsal.structured_live import read_env_file

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "env"
            path.write_text("DEEPSEEK_API_KEY=abc12345678\nSARVAM_API_KEY=zzz\nR1_LLM_MODEL=deepseek-flash\n",
                            encoding="utf-8")
            self.assertEqual(set(read_env_file(str(path))), {"DEEPSEEK_API_KEY", "R1_LLM_MODEL"})


if __name__ == "__main__":
    unittest.main()
