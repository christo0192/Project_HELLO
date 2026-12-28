"""Slice S5: the fences around the new structured modules.

Design v3 section 5.1 ("none imports phone*, agent, persistence, livekit, except
r1_structured_session.py, which follows r1_session.py"), plan fence 10 (R1 logs only through
``StructuredLogger``, never an utterance, a first name or a URL), and the owner rule that the phone
bot is never touched (no phone module, no phone switch).

Static scans of every ``r1_structured_*.py`` module, plus a clean-interpreter import of each one
that lists the modules it pulls in.  A missing module FAILS (the scan must never be vacuous).

Written by the independent test writer.  Pure: bare python.
"""
from __future__ import annotations

import ast
import re
import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import observability  # noqa: E402

# Design 5.1, the module table.
EXPECTED = {
    "r1_structured_script", "r1_structured_conductor", "r1_structured_estimate", "r1_structured_lines",
    "r1_structured_prompts", "r1_structured_guard", "r1_structured_held", "r1_structured_left",
    "r1_structured_session",
}
PURE = EXPECTED - {"r1_structured_held", "r1_structured_left", "r1_structured_session"}
LOG_METHODS = {"debug", "info", "warn", "warning", "error", "exception", "critical"}
# Names that carry candidate speech, identity or a URL: never a log value (as in test_r1_fences).
FORBIDDEN_VALUE_NAMES = {
    "text", "transcript", "utterance", "first_name", "url", "presigned", "message", "body", "content", "args",
    "context", "answer", "question", "heard", "reply", "line", "lines", "requirements", "script",
}
FSTRING_NAMES = {"outcome", "expected_status", "result", "kind", "getattr"}


def modules() -> dict[str, Path]:
    return {path.stem: path for path in sorted(HERE.glob("r1_structured_*.py"))}


def parse(path: Path) -> ast.Module:
    return ast.parse(path.read_text(encoding="utf-8"), filename=str(path))


def imported_names(tree: ast.Module) -> set[str]:
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            names.add(node.module)
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "import_module":
            if node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
                names.add(node.args[0].value)
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "__import__":
            if node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
                names.add(node.args[0].value)
    return names


def is_phone_module(name: str) -> bool:
    root = name.split(".")[0]
    return root == "agent" or root.startswith("phone") or root.startswith("m036")


class TestTheModulesExist(unittest.TestCase):
    def test_every_module_of_the_design_exists(self) -> None:
        missing = EXPECTED - set(modules())
        self.assertEqual(missing, set(), f"missing structured modules (design 5.1): {sorted(missing)}")

    def test_no_unexpected_structured_module(self) -> None:
        # A new module gets its own fence review; the table of 5.1 is the whole list.
        self.assertLessEqual(set(modules()), EXPECTED)


class TestImports(unittest.TestCase):
    def test_no_structured_module_imports_a_phone_module_or_the_agent(self) -> None:
        found = modules()
        self.assertTrue(found, "no r1_structured_*.py module exists yet")
        for name, path in found.items():
            with self.subTest(module=name):
                bad = sorted(n for n in imported_names(parse(path)) if is_phone_module(n))
                self.assertEqual(bad, [])

    def test_the_pure_modules_import_no_sdk_no_persistence_and_no_session(self) -> None:
        found = modules()
        self.assertTrue(found, "no r1_structured_*.py module exists yet")
        for name in sorted(PURE & set(found)):
            with self.subTest(module=name):
                names = imported_names(parse(found[name]))
                for banned in ("livekit", "persistence", "r1_persistence", "r1_session", "r1_structured_session",
                               "httpx", "urllib.request", "requests", "openai"):
                    self.assertFalse(any(n == banned or n.startswith(banned + ".") for n in names),
                                     f"{name} imports {banned}")

    def test_the_pure_modules_import_no_role_play_machinery(self) -> None:
        found = modules()
        self.assertTrue(found, "no r1_structured_*.py module exists yet")
        for name in sorted(PURE & set(found)):
            with self.subTest(module=name):
                names = imported_names(parse(found[name]))
                for banned in ("r1_roleplay", "r1_scheduler", "r1_tracker", "r1_commitment", "r1_negotiation",
                               "r1_world", "r1_prompts", "r1_staged_content"):
                    self.assertNotIn(banned, names)

    def test_a_clean_import_of_each_module_loads_no_phone_module(self) -> None:
        found = modules()
        self.assertTrue(found, "no r1_structured_*.py module exists yet")
        for name in sorted(found):
            code = (
                "import sys\n"
                f"sys.path.insert(0, {str(HERE)!r})\n"
                f"import {name}\n"
                "bad = sorted(m for m in sys.modules if m.split('.')[0] == 'agent' or m.split('.')[0].startswith('phone'))\n"
                "print('|'.join(bad))\n"
            )
            with self.subTest(module=name):
                done = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=120,
                                      cwd=str(HERE))
                self.assertEqual(done.returncode, 0, done.stderr[-600:])
                self.assertEqual(done.stdout.strip().splitlines()[-1] if done.stdout.strip() else "", "")


class TestNoPhoneSwitch(unittest.TestCase):
    def test_no_structured_module_reads_a_phone_switch(self) -> None:
        found = modules()
        self.assertTrue(found, "no r1_structured_*.py module exists yet")
        for name, path in found.items():
            with self.subTest(module=name):
                for node in ast.walk(parse(path)):
                    if isinstance(node, ast.Constant) and isinstance(node.value, str):
                        self.assertIsNone(re.search(r"\bPHONE_[A-Z0-9_]+", node.value), f"{name}:{node.lineno}")
                        self.assertNotRegex(node.value, r"^(?:M036|CHRISTY)_[A-Z0-9_]+$", f"{name}:{node.lineno}")


def log_calls(tree: ast.Module) -> list[ast.Call]:
    calls = []
    for node in ast.walk(tree):
        if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in LOG_METHODS
                and isinstance(node.func.value, ast.Name) and node.func.value.id in {"_log", "log", "logger", "LOG", "_logger"}):
            calls.append(node)
    return calls


class TestLogging(unittest.TestCase):
    def test_no_stdlib_logging_print_or_tracebacks(self) -> None:
        found = modules()
        self.assertTrue(found, "no r1_structured_*.py module exists yet")
        for name, path in found.items():
            with self.subTest(module=name):
                for node in ast.walk(parse(path)):
                    if isinstance(node, ast.Import):
                        self.assertFalse({"logging", "traceback", "warnings"} & {a.name for a in node.names}, node.lineno)
                    if isinstance(node, ast.ImportFrom):
                        self.assertNotIn(node.module, {"logging", "traceback", "warnings"}, node.lineno)
                    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
                        self.assertNotEqual(node.func.id, "print", node.lineno)
                    if isinstance(node, ast.Attribute):
                        self.assertNotIn(node.attr, {"getLogger", "print_exc", "format_exc", "print_stack"}, node.lineno)

    def test_only_the_structured_logger_logs(self) -> None:
        found = modules()
        self.assertTrue(found, "no r1_structured_*.py module exists yet")
        for name, path in found.items():
            tree = parse(path)
            calls = [c for c in log_calls(tree) if isinstance(c.func.value, ast.Name) and c.func.value.id == "_log"]
            others = [c for c in log_calls(tree) if isinstance(c.func.value, ast.Name)
                      and c.func.value.id in {"log", "logger", "LOG", "_logger"}]
            with self.subTest(module=name):
                self.assertEqual([c.lineno for c in others], [], "a logger other than _log")
                if not calls:
                    continue
                own = [node for node in tree.body if isinstance(node, ast.Assign)
                       and any(isinstance(t, ast.Name) and t.id == "_log" for t in node.targets)]
                imported = any(isinstance(node, ast.ImportFrom) and any(a.name == "_log" for a in node.names)
                               for node in tree.body)
                self.assertTrue(own or imported, "_log is neither a StructuredLogger nor the session's own")
                for node in own:
                    self.assertIsInstance(node.value, ast.Call)
                    self.assertEqual(getattr(node.value.func, "id", None), "StructuredLogger")
                    first = node.value.args[0] if node.value.args else None
                    self.assertIsInstance(first, ast.Constant)
                    self.assertEqual(first.value, "r1", "the structured modules log under the r1 component")

    def test_every_log_call_uses_the_event_catalogue_and_allowlisted_keys(self) -> None:
        allowed = observability._ALLOWED_META_KEYS
        found = modules()
        self.assertTrue(found, "no r1_structured_*.py module exists yet")
        for name, path in found.items():
            for call in log_calls(parse(path)):
                if not (isinstance(call.func.value, ast.Name) and call.func.value.id == "_log"):
                    continue
                where = f"{name}:{call.lineno}"
                with self.subTest(call=where):
                    self.assertIn(call.func.attr, {"debug", "info", "warn", "error"}, where)
                    first = call.args[0] if call.args else None
                    self.assertIsInstance(first, ast.Constant, where)
                    self.assertEqual(first.value, "unknown_event", where)
                    self.assertEqual(len(call.args), 1, where)
                    for keyword in call.keywords:
                        self.assertIn(keyword.arg, allowed, f"{where} {keyword.arg}")
                    self.assertTrue(any(k.arg == "error_type" for k in call.keywords), where)

    def test_no_log_value_can_carry_speech_a_name_a_url_or_an_exception_message(self) -> None:
        found = modules()
        self.assertTrue(found, "no r1_structured_*.py module exists yet")
        for name, path in found.items():
            for call in log_calls(parse(path)):
                for keyword in call.keywords:
                    where = f"{name}:{call.lineno} {keyword.arg}"
                    with self.subTest(call=where):
                        for node in ast.walk(keyword.value):
                            if isinstance(node, ast.Name):
                                self.assertNotIn(node.id, FORBIDDEN_VALUE_NAMES, where)
                            if isinstance(node, ast.Attribute):
                                self.assertNotIn(node.attr, FORBIDDEN_VALUE_NAMES | {"__cause__"}, where)
                            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
                                self.assertNotIn(node.func.id, {"str", "repr", "format"}, where)
                            if isinstance(node, ast.FormattedValue):
                                names = {n.id for n in ast.walk(node.value) if isinstance(n, ast.Name)}
                                self.assertTrue(names <= FSTRING_NAMES, f"{where} {names}")


if __name__ == "__main__":
    unittest.main()
