"""The S27 paid-check tool, offline: a fake provider, the real request bytes,
parsers and gates, the spend cap, and the key never echoed. No network."""

from __future__ import annotations

import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from tools import m036_auto_parts_eval as tool

KEY = "sk-test-only-never-printed"


def _env(tmp: Path) -> str:
    path = tmp / "deepseek.env"
    path.write_text(f"DEEPSEEK_API_KEY={KEY}\n", encoding="utf-8")
    return str(path)


class TestTool(unittest.TestCase):
    def test_question_list_holds_the_owner_plan_and_the_default_plan(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "q.json"
            with redirect_stdout(io.StringIO()):
                tool.main(["questions", "--out", str(out)])
            questions = json.loads(out.read_text(encoding="utf-8"))
        owner = json.loads(tool.OWNER_FIXTURE.read_text(encoding="utf-8"))["plan"]
        for row in owner:
            self.assertIn(" ".join(row["text"].split()), questions)
        self.assertIn("What are your expectations on CTC, and what's your notice period?", questions)
        self.assertEqual(len(questions), len({tool._norm(q) for q in questions}), "no duplicates")

    def test_the_ledger_stops_before_the_cap(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = tool.Ledger(Path(tmp) / "spend.json", 0.0001, "t")
            body = {"model": "deepseek-v4-flash", "messages": [{"role": "user", "content": "x" * 3000}],
                    "max_tokens": 16}
            with self.assertRaises(tool.BudgetStop):
                ledger.before(body)
            state = json.loads((Path(tmp) / "spend.json").read_text(encoding="utf-8"))
            self.assertTrue(state["runs"]["t"]["stopped_at_cap"])
        with self.assertRaises(SystemExit):
            tool.Ledger(Path(tempfile.gettempdir()) / "never.json", 5.0, "t")

    def test_client_refuses_a_missing_key_or_another_endpoint(self):
        with self.assertRaises(SystemExit):
            tool.Client({}, 1)
        with self.assertRaises(SystemExit):
            tool.Client({"DEEPSEEK_API_KEY": KEY, "DEEPSEEK_BASE_URL": "https://example.com/v1"}, 1)

    def test_read_with_a_fake_provider(self):
        sent = []

        def fake_post(self, body):
            sent.append(body)
            reply = json.loads(body["messages"][1]["content"][len("DATA "):])["reply"]
            letters = "A M M" if "many courses" in reply else "A A" if len(body["messages"][1]["content"]) % 2 else "M A"
            return letters, {"prompt_tokens": 300, "completion_tokens": 5}, 640, "ok"

        with tempfile.TemporaryDirectory() as tmp, patch.object(tool.Client, "post", fake_post):
            out = Path(tmp) / "read.json"
            printed = io.StringIO()
            with redirect_stdout(printed):
                tool.main(["read", "--env-file", _env(Path(tmp)), "--ledger", str(Path(tmp) / "s.json"),
                           "--out", str(out), "--repeats", "1"])
            report = json.loads(out.read_text(encoding="utf-8"))
            ledger_text = (Path(tmp) / "s.json").read_text(encoding="utf-8")
        self.assertNotIn(KEY, printed.getvalue() + json.dumps(report) + ledger_text)
        self.assertEqual(report["latency_ms"]["p50"], 640)
        self.assertGreater(report["spend_usd_total"], 0)
        self.assertIn("M -> M", report["confusion_expected_to_got"])
        self.assertTrue(all(b["model"] == "deepseek-v4-flash" and b["max_tokens"] == 16 for b in sent))
        q11 = [r for r in report["rows"] if r["key"] == "q11"]
        self.assertTrue(all(r.get("skipped") for r in q11), "a single-part question is not read")


class _FakeResponse:
    status = 200

    def read(self):
        return json.dumps({"choices": [{"message": {"content": "A M"}}],
                           "usage": {"prompt_tokens": 10, "completion_tokens": 2}}).encode("utf-8")


class _FakeConnection:
    made = 0

    def __init__(self, host, timeout):
        _FakeConnection.made += 1
        self.host = host
        self.headers = []

    def connect(self):
        pass

    def request(self, method, path, body, headers):
        self.headers.append(headers)

    def getresponse(self):
        return _FakeResponse()

    def close(self):
        pass


class TestOneConnectionP5(unittest.TestCase):
    def _posts(self, persistent):
        _FakeConnection.made = 0
        with patch("http.client.HTTPSConnection", _FakeConnection):
            client = tool.Client({"DEEPSEEK_API_KEY": KEY}, 5, persistent=persistent)
            outs = [client.post({"model": "deepseek-v4-flash", "messages": []}) for _ in range(3)]
        return client, outs

    def test_one_persistent_connection_by_default(self):
        client, outs = self._posts(True)
        self.assertEqual(_FakeConnection.made, 1)
        self.assertEqual(len(client.connect_ms), 1)
        self.assertTrue(all(o[0] == "A M" and o[3] == "ok" for o in outs))

    def test_a_new_connection_per_request_only_when_asked(self):
        client, _ = self._posts(False)
        self.assertEqual(_FakeConnection.made, 3)
        self.assertEqual(len(client.connect_ms), 3)


if __name__ == "__main__":
    unittest.main()
