"""M036 S21 (PHONE_SPEECH_ADMISSION): S02 admits every routed non-reply output.

Pure tests of the admission and its one output lease, source pins (no await,
no second wait, legal lines first), and the REAL native coordinator on S12's
virtual clock for the S02 path (no providers). Every ON assertion is paired
with S21 OFF.
"""

from __future__ import annotations

import ast
import asyncio
import json
import os
import re
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from tests.test_m036_recovery import _M036_BASE, _RecoveryCase, _Stall, _WordsPump
from tests.test_phone_gate import _FakeSpeech

import agent as agent_mod
import observability
import phone
import phone_recovery
import phone_speech_admission

FLAG = "PHONE_SPEECH_ADMISSION"
_VL = Path(__file__).resolve().parents[1]

#: S02 and S20 on in every arm; only S21 differs.
_S21_ON = {**_M036_BASE, "PHONE_M036_BUNDLE": "on", "PHONE_WATCHDOG_SPEECH_PAUSE": "on",
           "PHONE_REPAIR_BUDGET": "on", FLAG: "on"}
_S21_OFF = {**_S21_ON, FLAG: "off"}
#: S21 asked for, but a prerequisite (or the master) is off: never installed.
_S21_INERT = (
    {**_S21_ON, "PHONE_WATCHDOG_SPEECH_PAUSE": "off"},
    {**_S21_ON, "PHONE_REPAIR_BUDGET": "off"},
    {**_S21_ON, "PHONE_M036_BUNDLE": "off"},
)


class _Clock:
    def __init__(self) -> None:
        self.now = 100.0

    def __call__(self) -> float:
        return self.now


class _Line(_FakeSpeech):
    """A spoken handle that reports ``done()`` like the SDK SpeechHandle."""

    def __init__(self) -> None:
        super().__init__()
        self.finished = asyncio.Event()

    def done(self) -> bool:
        return self.finished.is_set()

    def finish(self) -> None:
        self.finished.set()

    def interrupt(self, *, force: bool = False):
        super().interrupt(force=force)
        self.finished.set()
        return self

    async def wait_for_playout(self):
        await self.finished.wait()


class _Done:
    """A handle with no ``done()`` at all (the older fakes): never busy."""


def _admission(clock=None, log=None):
    lines = [] if log is None else log
    adm = phone_speech_admission.SpeechAdmission(
        clock=clock or _Clock(), log=lambda level, **fields: lines.append((level, fields)),
    )
    return adm, lines


# -- flag reader and the dependency rule --------------------------------------

class TestFlagReader(unittest.TestCase):
    def test_master_and_child_are_both_required_and_read_literally(self):
        for env, expected in (({}, False), ({FLAG: "on"}, False),
                              ({"PHONE_M036_BUNDLE": "on"}, False),
                              ({"PHONE_M036_BUNDLE": "on", FLAG: " ON "}, True),
                              ({"PHONE_M036_BUNDLE": "off", FLAG: "on"}, False),
                              ({"PHONE_M036_BUNDLE": "on", FLAG: "true"}, False)):
            with self.subTest(env=env), patch.dict(os.environ, env, clear=True):
                self.assertIs(phone_speech_admission.speech_admission_enabled(), expected)
        source = (_VL / "phone_speech_admission.py").read_text(encoding="utf-8")
        self.assertEqual(set(re.findall(r'os\.getenv\("([A-Z0-9_]+)"\)', source)),
                         {"PHONE_SPEECH_ADMISSION"})
        self.assertIn("master_on = phone_m036_bundle.master_on()", source)
        self.assertNotIn("import agent", source)
        self.assertNotIn("livekit", source.split('"""', 2)[2])

    def test_module_packaging(self):
        dockerfile = (_VL / "Dockerfile").read_text(encoding="utf-8")
        copy = [line for line in dockerfile.splitlines() if line.startswith("COPY agent.py")]
        self.assertEqual(len(copy), 1)
        self.assertIn(" phone_speech_admission.py ", copy[0])
        quality = (_VL.parents[1] / ".github" / "workflows" / "quality.yml").read_text(encoding="utf-8")
        self.assertIn("app/voice-livekit/phone_speech_admission.py", quality)

    def test_effective_only_with_s02_and_s20(self):
        with patch.dict(os.environ, _S21_ON, clear=False):
            self.assertTrue(agent_mod._m036_effective_children()[FLAG])
        for env in (_S21_OFF, *_S21_INERT):
            with self.subTest(env={k: env[k] for k in (
                    "PHONE_M036_BUNDLE", "PHONE_WATCHDOG_SPEECH_PAUSE", "PHONE_REPAIR_BUDGET", FLAG)}), \
                    patch.dict(os.environ, env, clear=False):
                self.assertFalse(agent_mod._m036_effective_children()[FLAG])


# -- the pure admission -------------------------------------------------------

class TestAdmission(unittest.IsolatedAsyncioTestCase):
    async def test_legal_and_terminal_lines_are_always_admitted(self):
        clock = _Clock()
        adm, _ = _admission(clock)
        busy = _Line()
        adm.bind(busy, phone_speech_admission.PRESENCE, "silence_prompt", phone.PHONE_SILENCE_PROMPT_TEXT)
        for kind, family in ((phone_speech_admission.LEGAL, "revocation_confirm"),
                             (phone_speech_admission.TERMINAL, "deterministic_close"),
                             (phone_speech_admission.TERMINAL, "teardown_close")):
            with self.subTest(family=family):
                self.assertEqual(adm.admit(kind, family), phone_speech_admission.Admission(True, "legal"))
        adm.retire()
        self.assertEqual(adm.admit(phone_speech_admission.TERMINAL, "teardown_close"),
                         phone_speech_admission.Admission(True, "legal"), "even after the leg retired")
        self.assertEqual(busy.interrupt_calls, [], "admission never cuts anything")

    async def test_a_busy_lease_refuses_only_the_optional_lines(self):
        adm, _ = _admission()
        line = _Line()
        adm.bind(line, phone_speech_admission.LEGAL, "revocation_confirm", "x" * 40)
        for family in ("silence_prompt", "silence_nudge", "silence_goodbye", "qna_nudge"):
            self.assertEqual(adm.admit(phone_speech_admission.PRESENCE, family),
                             phone_speech_admission.Admission(False, "lease_busy"), family)
        self.assertEqual(adm.admit(phone_speech_admission.DELIVERY, "s15_reinvite"),
                         phone_speech_admission.Admission(False, "lease_busy"))
        for family in ("s02_fallback", "s14_tail", "s18_yield", "s16_respeak"):
            # D5 / review A5: a recovery re-say is never refused (dead air).
            self.assertEqual(adm.admit(phone_speech_admission.DELIVERY, family),
                             phone_speech_admission.Admission(True, "admitted_over_busy"), family)
        line.finish()
        self.assertEqual(adm.admit(phone_speech_admission.PRESENCE, "silence_prompt"),
                         phone_speech_admission.Admission(True, "admitted"))
        self.assertIsNone(adm.lease, "a done handle releases the lease by itself")

    async def test_the_lease_is_never_stuck(self):
        clock = _Clock()
        adm, lines = _admission(clock)
        text = phone.PHONE_SILENCE_PROMPT_TEXT
        wedged = _Line()
        adm.bind(wedged, phone_speech_admission.PRESENCE, "silence_prompt", text)
        bound = phone_recovery.playout_stall_bound(text)
        clock.now += bound - 0.001
        self.assertIsNotNone(adm.busy())
        clock.now += 0.002
        self.assertIsNone(adm.busy(), "past the existing playout-stall bound: expired")
        self.assertEqual(adm.counters.get("lease_expired"), 1)
        self.assertIn("lease_expired", [f["error_category"] for _, f in lines])
        # A handle that cannot say whether it is done never holds the lease.
        adm.bind(_Done(), phone_speech_admission.PRESENCE, "silence_prompt", text)
        self.assertIsNone(adm.busy())
        odd = _Line()
        odd.done = lambda: "maybe"
        adm.bind(odd, phone_speech_admission.PRESENCE, "silence_prompt", text)
        self.assertIsNone(adm.busy(), "a non-boolean answer is not 'still playing'")

    async def test_release_is_by_exact_handle_only(self):
        adm, _ = _admission()
        mine, other = _Line(), _Line()
        adm.bind(mine, phone_speech_admission.DELIVERY, "s15_reinvite", "x")
        adm.release(other)
        self.assertIs(adm.lease.handle, mine)
        self.assertEqual(adm.counters.get("stale_event_rejected"), 1)
        adm.release(mine)
        self.assertIsNone(adm.lease)

    async def test_one_lease_at_a_time_and_the_newest_binding_wins(self):
        adm, _ = _admission()
        first, second = _Line(), _Line()
        adm.bind(first, phone_speech_admission.PRESENCE, "silence_prompt", "x")
        adm.bind(second, phone_speech_admission.DELIVERY, "s02_fallback", "y")
        self.assertIs(adm.lease.handle, second)
        self.assertEqual(adm.lease.seq, 2, "sequence numbers, not clock times")

    async def test_holder_never_lets_s02_cut_a_legal_line(self):
        adm, _ = _admission()
        legal, prompt, reply = _Line(), _Line(), _Line()
        adm.bind(legal, phone_speech_admission.LEGAL, "revocation_confirm", "x")
        self.assertIs(adm.holder(current=legal).handle, legal, "current legal line: wait")
        self.assertIs(adm.holder(current=reply).handle, legal)
        self.assertIsNone(adm.holder(current=reply, exempt={id(legal)}))
        adm.bind(prompt, phone_speech_admission.PRESENCE, "silence_prompt", "x")
        self.assertIsNone(adm.holder(current=prompt), "current non-legal line: today's cancel")
        self.assertIs(adm.holder(current=reply).handle, prompt, "older line still playing: wait")

    async def test_retire_closes_the_epoch(self):
        a, _ = _admission()
        b, _ = _admission()
        self.assertNotEqual(a.epoch, b.epoch)
        line = _Line()
        a.bind(line, phone_speech_admission.PRESENCE, "silence_prompt", "x")
        a.retire()
        self.assertIsNone(a.lease)
        self.assertEqual(a.admit(phone_speech_admission.DELIVERY, "s02_fallback"),
                         phone_speech_admission.Admission(False, "stale_epoch"))
        self.assertIsNone(a.bind(_Line(), phone_speech_admission.PRESENCE, "silence_prompt", "x"))
        self.assertIsNone(b.lease, "another leg's admission is untouched")

    async def test_playout_future_completes_never_raises_and_cancel_keeps_the_lease(self):
        clock = _Clock()
        adm, _ = _admission(clock)
        line = _Line()
        lease = adm.bind(line, phone_speech_admission.LEGAL, "revocation_confirm", "x")
        future = adm.playout_future(lease)
        await asyncio.sleep(0)
        self.assertFalse(future.done())
        line.finish()
        await future
        self.assertIsNone(adm.lease)

        class Raises(_Line):
            async def wait_for_playout(self):
                raise RuntimeError("socket")
        bad = Raises()
        future = adm.playout_future(adm.bind(bad, phone_speech_admission.LEGAL, "revocation_confirm", "x"))
        await future  # no exception
        self.assertIsNone(adm.lease)

        kept = _Line()
        future = adm.playout_future(adm.bind(kept, phone_speech_admission.LEGAL, "revocation_confirm", "x"))
        await asyncio.sleep(0)
        future.cancel()
        await asyncio.gather(future, return_exceptions=True)
        self.assertIs(adm.lease.handle, kept, "the observer stopping is not the line stopping")
        self.assertIsNone(adm.playout_future(adm.bind(_Done(), phone_speech_admission.LEGAL,
                                                      "revocation_confirm", "x")))

    async def test_playout_future_ends_at_the_bound_of_a_wedged_line(self):
        loop_clock = asyncio.get_running_loop().time
        adm, _ = _admission(clock=loop_clock)
        wedged = _Stall()
        wedged.done = lambda: False
        lease = adm.bind(wedged, phone_speech_admission.PRESENCE, "silence_prompt", "")
        lease.limit_sec = 0.05  # shortened for the test; the bound itself is pinned above
        await asyncio.wait_for(adm.playout_future(lease), timeout=1.0)
        self.assertIsNone(adm.lease)

    async def test_unknown_families_and_kinds_never_silence(self):
        adm, _ = _admission()
        adm.bind(_Line(), phone_speech_admission.LEGAL, "revocation_confirm", "x")
        self.assertEqual(adm.admit(phone_speech_admission.PRESENCE, "brand_new_site"),
                         phone_speech_admission.Admission(True, "unlisted"))


class TestTrace(unittest.TestCase):
    def test_one_content_free_line_per_turn_survives_the_real_logger(self):
        emitted: list[str] = []
        logger = observability.StructuredLogger("agent", writer=emitted.append)
        adm = phone_speech_admission.SpeechAdmission(
            clock=_Clock(), log=lambda level, **f: getattr(logger, level)("unknown_event", **f))
        adm.open_turn(question_index=2, exchange_id=7, revision=1, candidate_speaking=False,
                      held_input=True, recovery_active=False)
        self.assertTrue(adm.admit(phone_speech_admission.PRESENCE, "silence_prompt").admitted)
        line = _Line()
        adm.bind(line, phone_speech_admission.PRESENCE, "silence_prompt", phone.PHONE_SILENCE_PROMPT_TEXT)
        line.finish()
        adm.open_turn(question_index=3, exchange_id=8, revision=2, candidate_speaking=True,
                      held_input=False, recovery_active=False)
        adm.retire()
        traces = [json.loads(x) for x in emitted]
        traces = [t for t in traces if t.get("error_type") == phone_speech_admission.TRACE_LOG_TYPE]
        self.assertEqual(len(traces), 2, "one line per turn, flushed by the next turn / retire")
        first, second = traces
        self.assertEqual((first["error_category"], first["rejection_reason"], first["phase"],
                          first["turn_index"], first["option_count"], first["schema"]),
                         ("admitted", "admitted", "silence_prompt", 1, 1, "q2.a7.fn.h1.o1.dp"))
        self.assertEqual((second["error_category"], second["schema"], second["option_count"]),
                         ("no_output", "q3.a8.fc.h0.ox.dn", 2))
        allowed = observability._ALLOWED_META_KEYS | {
            "timestamp", "level", "event", "component", "correlationId"}
        for line_ in traces:
            self.assertLessEqual(set(line_), allowed)
            self.assertRegex(line_["schema"], r"^[a-zA-Z0-9_:.\-]{1,64}$")
        self.assertNotIn(phone.PHONE_SILENCE_PROMPT_TEXT, "".join(emitted))

    def test_every_decision_log_is_allowlisted(self):
        lines = []
        adm, _ = _admission(log=lines)
        adm.bind(_Line(), phone_speech_admission.LEGAL, "revocation_confirm", "x")
        adm.admit(phone_speech_admission.PRESENCE, "silence_prompt")
        adm.admit(phone_speech_admission.DELIVERY, "s02_fallback")
        for _, fields in lines:
            self.assertLessEqual(set(fields), observability._ALLOWED_META_KEYS)
            self.assertIn(fields.get("rejection_reason", "admitted"), phone_speech_admission.REASONS)


# -- source pins ----------------------------------------------------------------

class TestSourcePins(unittest.TestCase):
    SYNC = ("admit", "bind", "busy", "holder", "release", "open_turn", "retire",
            "_flush", "_note", "count", "_emit", "playout_future")
    WAITS = {"sleep", "create_task", "call_later", "wait_for", "wait", "gather"}

    def _class(self, name, module="phone_speech_admission.py"):
        tree = ast.parse((_VL / module).read_text(encoding="utf-8"))
        return next(n for n in ast.walk(tree) if isinstance(n, ast.ClassDef) and n.name == name)

    def test_the_admission_never_waits(self):
        cls = self._class("SpeechAdmission")
        methods = {n.name: n for n in cls.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
        async_methods = sorted(n for n, node in methods.items() if isinstance(node, ast.AsyncFunctionDef))
        self.assertEqual(async_methods, ["_observe"], "only the playout observer is a coroutine")
        for name in self.SYNC:
            node = methods[name]
            with self.subTest(method=name):
                self.assertIsInstance(node, ast.FunctionDef)
                self.assertFalse([n for n in ast.walk(node) if isinstance(n, (ast.Await, ast.AsyncFor,
                                                                             ast.AsyncWith))])
                calls = {getattr(n.func, "attr", getattr(n.func, "id", None))
                         for n in ast.walk(node) if isinstance(n, ast.Call)}
                self.assertFalse(calls & self.WAITS, calls & self.WAITS)
                if name != "playout_future":
                    self.assertNotIn("ensure_future", calls)

    def test_controller_hooks_are_synchronous(self):
        cls = self._class("RecoveryController", "phone_recovery.py")
        for name in ("_admission_hold", "_admission_spares"):
            node = next(n for n in cls.body if getattr(n, "name", None) == name)
            self.assertIsInstance(node, ast.FunctionDef, name)
            self.assertFalse([n for n in ast.walk(node) if isinstance(n, ast.Await)], name)

    def test_legal_kinds_are_checked_before_anything_else(self):
        node = next(n for n in self._class("SpeechAdmission").body if getattr(n, "name", None) == "admit")
        first = next(n for n in node.body if isinstance(n, ast.If))
        self.assertIn("ALWAYS_ADMITTED", ast.unparse(first.test))

    def test_every_routed_say_admits_first_and_binds_its_exact_handle(self):
        source = (_VL / "agent.py").read_text(encoding="utf-8")
        families = re.findall(r'_m036_admitted\(phone_speech_admission\.[A-Z]+, "([a-z0-9_]+)"\)', source)
        binds = re.findall(r'_m036_bind\(\s*\w+, phone_speech_admission\.[A-Z]+, "([a-z0-9_]+)"', source)
        routes = set(re.findall(r'\(phone_speech_admission\.[A-Z]+, "([a-z0-9_]+)"\)', source))
        expected = phone_speech_admission.FAMILIES
        self.assertEqual(set(families) | routes, expected)
        self.assertEqual(set(binds) | {"revocation_confirm", "s16_respeak"}, expected)
        self.assertTrue(phone_speech_admission.NEVER_REFUSED <= expected)


    #: ``session.say`` sites in the call loop that are deliberately NOT routed.
    #: ``native_say`` is dead code (never called; pinned below).
    UNROUTED_SAY_SITES = frozenset({"native_say"})

    def test_every_call_loop_say_is_admitted_synchronously_then_bound(self):
        """Review N2: an AST walk, not a regex. Every ``session.say`` inside
        ``_run_native_phone_screening`` is preceded in its own function by an
        ``_m036_admitted`` call with no await in between (admit, then speak in
        the same synchronous run) and followed by ``_m036_bind``; or the site
        is on the explicit not-routed list. A new say site fails here."""
        tree = ast.parse((_VL / "agent.py").read_text(encoding="utf-8"))
        run = next(n for n in ast.walk(tree) if isinstance(n, ast.AsyncFunctionDef)
                   and n.name == "_run_native_phone_screening")

        def own(fn):
            out = []

            def walk(node):
                for child in ast.iter_child_nodes(node):
                    if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                        continue
                    out.append(child)
                    walk(child)
            walk(fn)
            return out

        def calls(nodes, name):
            return [n.lineno for n in nodes if isinstance(n, ast.Call)
                    and getattr(n.func, "id", None) == name]

        functions = [run] + [n for n in ast.walk(run) if n is not run
                             and isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
        seen = set()
        for fn in functions:
            nodes = own(fn)
            says = [n.lineno for n in nodes if isinstance(n, ast.Call)
                    and getattr(n.func, "attr", None) == "say"
                    and isinstance(n.func.value, ast.Name) and n.func.value.id == "session"]
            if not says:
                continue
            seen.add(fn.name)
            if fn.name in self.UNROUTED_SAY_SITES:
                continue
            admits, binds = calls(nodes, "_m036_admitted"), calls(nodes, "_m036_bind")
            awaits = [n.lineno for n in nodes if isinstance(n, ast.Await)]
            for line in says:
                with self.subTest(site=fn.name, line=line):
                    before = [a for a in admits if a < line]
                    self.assertTrue(before, "admitted before it speaks")
                    self.assertFalse([w for w in awaits if max(before) < w < line],
                                     "no await between admit and say")
                    self.assertTrue([b for b in binds if b > line], "the spoken handle is bound")
        self.assertLessEqual(self.UNROUTED_SAY_SITES, seen, "the not-routed list names real sites")
        dead = [n for n in ast.walk(run) if isinstance(n, ast.Call)
                and getattr(n.func, "id", None) == "native_say"]
        self.assertEqual(dead, [], "native_say stays unused")

    def test_the_s16_respeak_never_waits_before_it_speaks(self):
        """Review N3: the re-said first question is admitted at once (never
        refused) and queued by the SDK behind any playing line; no wait of its
        own outside S02 (a wait could also let a turn reply jump ahead)."""
        source = (_VL / "agent.py").read_text(encoding="utf-8")
        self.assertFalse("_m036_await_lease" in source, "no separate lease wait")
        tree = ast.parse(source)
        node = next(n for n in ast.walk(tree)
                    if isinstance(n, ast.AsyncFunctionDef) and n.name == "_speak_preloop")
        says = [n.lineno for n in ast.walk(node) if isinstance(n, ast.Call)
                and getattr(n.func, "attr", None) == "say"]
        awaits = [n.lineno for n in ast.walk(node) if isinstance(n, ast.Await)]
        self.assertTrue(says)
        self.assertFalse([at for at in awaits if at < min(says)],
                         "no await before the pre-loop line is spoken")

    def test_the_real_sdk_module_resolves_every_name_it_uses(self):
        """Review M1: that module skips on bare python, so a moved name only
        failed on the real-SDK CI step. Its admission module is imported at
        module level and every attribute it reads must exist."""
        tree = ast.parse((_VL / "tests" / "test_m036_speech_admission_sdk.py").read_text(encoding="utf-8"))
        imports = [n for n in tree.body if isinstance(n, ast.Import)
                   for alias in n.names if alias.name == "phone_speech_admission"]
        self.assertTrue(imports, "imported at module level")
        alias = next(a.asname or a.name for n in tree.body if isinstance(n, ast.Import)
                     for a in n.names if a.name == "phone_speech_admission")
        used = {n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute)
                and isinstance(n.value, ast.Name) and n.value.id == alias}
        self.assertTrue(used)
        self.assertEqual(sorted(a for a in used if not hasattr(phone_speech_admission, a)), [])
        self.assertNotIn("phone_recovery", {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)})


# -- the real coordinator (virtual clock) --------------------------------------

class _AdmissionCase(_RecoveryCase):
    """The S02 recovery harness (real coordinator, virtual clock)."""


class TestFlagOff(_AdmissionCase):
    def test_never_installed_unless_s02_s20_and_s21_are_effective(self):
        async def body(ctx):
            return ctx.agent._m036_speech_admission, ctx.agent._m036_yield_recovery \
                if hasattr(ctx.agent, "_m036_yield_recovery") else None
        for env in (_S21_OFF, *_S21_INERT):
            with self.subTest(env={k: env[k] for k in (
                    "PHONE_M036_BUNDLE", "PHONE_WATCHDOG_SPEECH_PAUSE", "PHONE_REPAIR_BUDGET", FLAG)}):
                admission, _ = self.run_profile(env, body)["result"]
                self.assertIsNone(admission)
        admission, _ = self.run_profile(_S21_ON, body)["result"]
        self.assertIsInstance(admission, phone_speech_admission.SpeechAdmission)

    def test_s02_recovery_timing_and_wording_are_identical(self):
        """0 ms added on every S02 path when nothing else holds the lease."""
        async def quiet(ctx):
            await asyncio.sleep(8)

        async def recent_end(ctx):
            await asyncio.sleep(3.5)
            ctx.speaking["ended_mono"] = agent_mod._monotonic()
            await asyncio.sleep(6)

        async def healthy(ctx):
            await asyncio.sleep(3.999)
            ctx.agent._on_tts_first_frame(ctx.generation, ctx.clock.monotonic(), ctx.clock.wall())
            await asyncio.sleep(3)

        for name, body, kwargs in (("quiet", quiet, {}), ("recent_end", recent_end, {}),
                                   ("healthy", healthy, {}),
                                   ("monologue", quiet, {"speaking": {"value": True}})):
            with self.subTest(case=name):
                on = self.run_profile(_S21_ON, body, **dict(kwargs))
                off = self.run_profile(_S21_OFF, body, **{k: dict(v) for k, v in kwargs.items()})
                self.assertEqual(on, off)


class _Playing(_Line):
    """A legal line still playing when the reply's watchdog fires."""


class TestS02NeverCutsALegalLine(_AdmissionCase):
    def run_case(self, profile):
        async def body(ctx):
            legal = _Playing()
            adm = ctx.agent._m036_speech_admission
            if adm is not None:
                self.assertTrue(adm.admit(phone_speech_admission.LEGAL, "revocation_confirm").admitted)
                adm.bind(legal, phone_speech_admission.LEGAL, "revocation_confirm",
                         phone.PHONE_WITHDRAWAL_CONFIRM_TEXT)
            ctx.hooks["reply_handle"][0] = legal  # the latest speech when it fires
            asyncio.get_running_loop().call_later(6.0, legal.finish)
            await asyncio.sleep(12)
            return legal
        return self.run_profile(profile, body)

    def test_the_legal_line_plays_out_then_the_owed_fallback_speaks(self):
        on = self.run_case(_S21_ON)
        off = self.run_case(_S21_OFF)
        # Today: S02 force-cancels whatever handle is current, legal or not.
        self.assertEqual(off["result"].interrupt_calls, [True])
        self.assertEqual(len(off["says"]), 1)
        self.assertAlmostEqual(off["says"][0][0], 4.0, delta=0.01)
        # S21: never cut; the owed fallback follows once the line ended.
        self.assertEqual(on["result"].interrupt_calls, [])
        self.assertEqual(len(on["says"]), 1)
        self.assertEqual(on["says"][0][1], off["says"][0][1], "same model-free fallback text")
        self.assertGreaterEqual(on["says"][0][0], 6.0)
        self.assertLessEqual(on["says"][0][0], 6.0 + phone_recovery.POLL_SEC + 0.01)
        self.assertEqual(on["exits"], ["fallback_spoken"])
        self.assertEqual(on["fallbacks"], 1)
        self.assertGreaterEqual(on["counters"].get("admission_spared", 0), 1)
        self.assertFalse(on["active"])

    def test_a_wedged_legal_line_is_never_cut_and_the_owed_fallback_still_speaks(self):
        """A legal line that never finishes is not cut by S02 either. The
        episode waits for it only up to S02's own hard-exit bound, then speaks
        the owed fallback (queued by the SDK behind the legal line), never a
        silent exit (review N4; replaces the stage's first "no owed fallback"
        cost). The ladder then keeps today's spacing from that fallback."""
        async def body(ctx):
            legal = _Playing()
            adm = ctx.agent._m036_speech_admission
            if adm is not None:
                adm.bind(legal, phone_speech_admission.LEGAL, "revocation_confirm",
                         phone.PHONE_WITHDRAWAL_CONFIRM_TEXT)
            ctx.hooks["reply_handle"][0] = legal
            ctx.hooks["agent_listening"].set()
            await asyncio.sleep(40)
            return legal, (list(adm.decisions) if adm is not None else None)
        on = self.run_profile(_S21_ON, body, prompt_sec=5.0)
        off = self.run_profile(_S21_OFF, body, prompt_sec=5.0)
        legal, decisions = on["result"]
        self.assertEqual(legal.interrupt_calls, [])
        self.assertEqual(off["result"][0].interrupt_calls, [True], "today: cut at 4 s")
        self.assertEqual(on["exits"], ["fallback_spoken"])
        self.assertFalse(on["active"])
        self.assertEqual(on["fallbacks"], 1)
        self.assertEqual(on["says"][0][1], off["says"][0][1], "same model-free fallback text")
        self.assertLessEqual(on["says"][0][0], off["says"][0][0] + phone_recovery.HARD_EXIT_SEC
                             + phone_recovery.POLL_SEC + 0.01)
        self.assertEqual(on["counters"].get("forced_admission_bound"), 1)
        prompts = [at for at, text in on["says"] if text == phone.PHONE_SILENCE_PROMPT_TEXT]
        self.assertTrue(prompts, "liveness: the ladder resumes")
        self.assertEqual([d for d in decisions if not d[1]], [])
        self.assertEqual(decisions[0], ("s02_fallback", True, "admitted_over_busy"))

class TestLadderAdmission(_AdmissionCase):
    def run_case(self, profile, *, lease_for):
        async def body(ctx):
            # The reply played (no recovery episode): only the ladder decides.
            ctx.agent._on_tts_first_frame(ctx.generation, ctx.clock.monotonic(), ctx.clock.wall())
            adm = ctx.agent._m036_speech_admission
            line = _Line()
            if adm is not None:
                adm.bind(line, phone_speech_admission.DELIVERY, "s15_reinvite", "x" * 40)
            asyncio.get_running_loop().call_later(lease_for, line.finish)
            ctx.hooks["agent_listening"].set()
            await asyncio.sleep(30)
            return list(adm.decisions) if adm is not None else None
        return self.run_profile(profile, body, prompt_sec=5.0)

    def test_the_prompt_never_speaks_over_another_admitted_line(self):
        on = self.run_case(_S21_ON, lease_for=7.0)
        off = self.run_case(_S21_OFF, lease_for=7.0)
        prompt = phone.PHONE_SILENCE_PROMPT_TEXT
        self.assertEqual(off["says"][0], (5.0, prompt), "today: over the playing line")
        # Refused at 5 s (before any ladder state changed), the window
        # restarts exactly as it does today on bot activity; the prompt then
        # speaks after the line ended.
        self.assertEqual(on["says"][0], (10.0, prompt))
        self.assertEqual(on["result"][0], ("silence_prompt", False, "lease_busy"))
        self.assertEqual(on["result"][1], ("silence_prompt", True, "admitted"))
        # The rest of the ladder keeps today's spacing from the prompt.
        self.assertEqual([round(at - on["says"][0][0], 3) for at, _ in on["says"]],
                         [round(at - off["says"][0][0], 3) for at, _ in off["says"]][:len(on["says"])])

    def test_no_lease_means_an_identical_ladder(self):
        on = self.run_case(_S21_ON, lease_for=0.0)
        off = self.run_case(_S21_OFF, lease_for=0.0)
        self.assertEqual(on["says"], off["says"])
        self.assertEqual(on["exits"], off["exits"])


class TestHoldNeverSilencesTheFallback(_AdmissionCase):
    """Review N5 / N4: waiting for another admitted line must never turn the
    owed S02 fallback into a silent exit. A forced release (missing
    evidence / speech cap) is never held, and a hold ends at S02's own hard
    exit bound with the fallback spoken (the SDK queues it behind the line,
    which is never cut). No new deadline: only S02's existing bounds."""

    def run_case(self, profile, *, finish_at, words=False):
        async def body(ctx):
            adm = ctx.agent._m036_speech_admission
            line = _Line()
            if adm is not None:
                adm.bind(line, phone_speech_admission.DELIVERY, "s15_reinvite", "x" * 200)
            asyncio.get_running_loop().call_later(finish_at, line.finish)
            if words:
                phone_recovery.note_vad_event(
                    ctx.speaking, "inference_done",
                    types.SimpleNamespace(speaking=True, silence_duration=0.0),
                    agent_mod._monotonic(),
                )
                ctx.pumps.append(_WordsPump(ctx.speaking, speaking=True))
            ctx.hooks["agent_listening"].set()
            await asyncio.sleep(40)
            return line
        return self.run_profile(profile, body, speaking={"value": True})

    def test_missing_evidence_forces_the_fallback_on_time(self):
        on = self.run_case(_S21_ON, finish_at=30.0, words=True)
        off = self.run_case(_S21_OFF, finish_at=30.0, words=True)
        self.assertEqual(off["exits"], ["fallback_spoken"])
        self.assertTrue(on["says"], "never a silent missing-evidence exit")
        self.assertEqual(on["says"][0], off["says"][0], "same moment, same model-free text")
        self.assertEqual(on["exits"], off["exits"])
        self.assertEqual(on["result"].interrupt_calls, [], "the older admitted line is never cut")
        self.assertEqual(on["counters"].get("forced_missing_evidence"), 1)

    def test_a_hold_ends_at_the_hard_exit_with_the_fallback_spoken(self):
        on = self.run_case(_S21_ON, finish_at=30.0)
        off = self.run_case(_S21_OFF, finish_at=30.0)
        self.assertEqual(off["exits"], ["fallback_spoken"])
        self.assertTrue(on["says"], "never a silent drain_unconfirmed exit")
        self.assertEqual(on["says"][0][1], off["says"][0][1])
        self.assertGreater(on["says"][0][0], off["says"][0][0], "it did wait for the line")
        self.assertLessEqual(on["says"][0][0], off["says"][0][0] + phone_recovery.HARD_EXIT_SEC)
        self.assertEqual(on["exits"], ["fallback_spoken"])
        self.assertEqual(on["counters"].get("forced_admission_bound"), 1)
        self.assertNotIn("exit_10s", on["counters"])
        self.assertEqual(on["result"].interrupt_calls, [])

    def test_a_line_that_ends_first_is_simply_waited_for(self):
        on = self.run_case(_S21_ON, finish_at=12.0)
        off = self.run_case(_S21_OFF, finish_at=12.0)
        self.assertEqual(on["says"][0][1], off["says"][0][1])
        self.assertAlmostEqual(on["says"][0][0], 12.0, delta=phone_recovery.POLL_SEC + 0.01)
        self.assertNotIn("forced_admission_bound", on["counters"])
        self.assertEqual(on["exits"], ["fallback_spoken"])


if __name__ == "__main__":
    unittest.main()
