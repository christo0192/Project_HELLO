"""The inbound call server's worker: parking, waking, one call, leaving (M065).

The Desk is driven with a stand-in server and scripted answers of the API; the last class runs the real
SDK server object, so a changed SDK breaks here and not in production.
"""

from __future__ import annotations

import _socket
import ast
import asyncio
import contextlib
import http.server
import io
import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock

import phone_inbound_worker as w

ROOT = Path(__file__).resolve().parents[1]
CALL = {"call_uuid": "00000000-0000-4000-8000-00000000000a", "kind": "call"}
CHECK = {"call_uuid": "check-aaaaaa1", "kind": "check"}

FAST = {
    "ASK_EVERY_SEC": 0.02,
    "STANDBY_ASK_EVERY_SEC": 0.02,
    "UNKNOWN_ASK_EVERY_SEC": 0.05,
    "WAKE_TICK_SEC": 0.005,
    "SLEEP_AFTER_SEC": 0.1,
    "QUIET_SEC": 0.1,
    "SUSPEND_WAIT_SEC": 0.2,
    "CLOCK_WAIT_SEC": 0.15,
    "REGISTER_WAIT_SEC": 0.25,
    "JOB_WAIT_SEC": 0.25,
    "CLOSE_WAIT_SEC": 0.2,
    "REFUSED_AFTER_SEC": 5.0,
}

ORIGINAL = {name: getattr(w, name, None) for name in FAST}


class Clock:
    """The machine's wall clock. The monotonic clock is the real one, which a pause does not move."""

    def __init__(self) -> None:
        self.offset = 0.0

    def __call__(self) -> float:
        return time.time() + self.offset


class FakeServer:
    def __init__(self, warm: int = 1) -> None:
        self.active_jobs: list[object] = []
        self.handlers: dict[str, object] = {}
        self.log: list[str] = []
        queue = types.SimpleNamespace(qsize=lambda: warm)
        self._proc_pool = types.SimpleNamespace(_warmed_proc_queue=queue)
        self.closed = asyncio.Event()
        self.drain_fails = False
        self.close_hangs = False

    def on(self, name: str, fn: object) -> None:
        self.handlers[name] = fn

    async def _connection_task(self) -> None:
        self.log.append("connected")
        await asyncio.Event().wait()

    async def drain(self, timeout: object = "default") -> None:
        self.log.append(f"drain timeout={timeout}")
        if self.drain_fails:
            raise RuntimeError("x")
        while self.active_jobs:
            await asyncio.sleep(0.005)

    async def aclose(self) -> None:
        self.log.append("aclose")
        if self.close_hangs:
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.Event().wait()
            await asyncio.Event().wait()  # a close that shields itself outlives one cancellation
        self.closed.set()


class Api:
    """Answers by event; `claim` and `mode` can be changed while the test runs."""

    def __init__(self, clock: Clock) -> None:
        self.clock = clock
        self.events: list[str] = []
        self.codes: list[tuple[str, str | None, bool | None]] = []
        self.claim: dict[str, str] | None = None
        self.mode = "suspend"
        self.status = "ok"
        self.sleep = True
        self.lag = 0.0
        self.registered_phase = "registered"
        self.hang = False
        self.refuse = False

    async def post(self, event: str, *, code: str | None = None, ok: bool | None = None) -> dict | None:
        self.events.append(event)
        self.codes.append((event, code, ok))
        if self.hang:
            await asyncio.Event().wait()
        if self.refuse:
            return None
        if event == "check_done":
            self.claim = None
        return {
            "ok": True,
            "status": self.status,
            "phase": self.registered_phase if event == "registered" else "x",
            "claim": self.claim,
            "sleep": event == "ask_sleep" and self.sleep and self.claim is None,
            "mode": self.mode,
            "server_time_ms": (self.clock() + self.lag) * 1000,
        }


class DeskTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        patches = [mock.patch.object(w, name, value) for name, value in FAST.items()]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        self.out = io.StringIO()
        redirect = contextlib.redirect_stdout(self.out)
        redirect.__enter__()
        self.addCleanup(redirect.__exit__, None, None, None)

    def make(self, *, warm: int = 1, reachable: bool = True) -> None:
        self.clock = Clock()
        self.server = FakeServer(warm)
        self.api = Api(self.clock)
        self.exits: list[int] = []
        self.desk = w.Desk(
            self.server, self.api.post, wall=self.clock, sockets=lambda: 0, reachable=lambda: reachable,
            end_process=self.exits.append,
        )
        self.task = asyncio.create_task(self.server._connection_task())
        self.addAsyncCleanup(self.stop)

    async def stop(self) -> None:
        self.task.cancel()
        for task in list(self.desk._tasks):
            task.cancel()
        await asyncio.sleep(0)

    async def until(self, what, seconds: float = 10.0) -> None:
        async with asyncio.timeout(seconds):
            while not what():
                await asyncio.sleep(0.005)

    async def test_parks_without_livekit_and_asks_to_sleep(self) -> None:
        self.make()
        await self.until(lambda: "ask_sleep" in self.api.events)
        self.assertEqual(self.api.events[0], "parked")
        self.assertIn("poll", self.api.events)
        self.assertEqual(self.server.log, [])
        self.assertIn("phone_inbound inbound_parked sockets=0", self.out.getvalue())

    async def test_after_the_permission_it_is_silent(self) -> None:
        self.make()
        await self.until(lambda: "inbound_sleep_granted" in self.out.getvalue())
        sent = len(self.api.events)
        await asyncio.sleep(0.07)
        self.assertEqual(len(self.api.events), sent)

    async def test_a_jump_of_the_wall_clock_is_a_wake_and_finds_the_caller_at_once(self) -> None:
        with mock.patch.object(w, "QUIET_SEC", 30.0):
            self.make()
            await self.until(lambda: "inbound_sleep_granted" in self.out.getvalue())
            self.api.claim = CALL
            self.clock.offset += 3_600
            await self.until(lambda: self.server.log == ["connected"], 0.3)
        self.assertIn("inbound_woke asleep_s=3600", self.out.getvalue())

    async def test_without_a_visible_jump_the_questions_find_the_caller(self) -> None:
        self.make()
        await self.until(lambda: "inbound_sleep_granted" in self.out.getvalue())
        self.api.claim = CALL
        await self.until(lambda: self.server.log == ["connected"], 0.5)

    async def test_a_question_lost_in_the_pause_does_not_hold_up_the_next(self) -> None:
        self.make()
        await self.until(lambda: "poll" in self.api.events)
        self.api.hang = True
        await asyncio.sleep(0.05)
        self.api.hang, self.api.claim = False, CALL
        self.clock.offset += 60
        await self.until(lambda: self.server.log == ["connected"], 0.2)

    async def test_a_hanging_question_does_not_hold_up_the_next_even_without_a_wake(self) -> None:
        self.make()
        self.api.hang = True
        await asyncio.sleep(0.03)
        self.api.hang, self.api.claim = False, CALL
        await self.until(lambda: self.server.log == ["connected"], 0.2)

    async def test_the_idle_time_starts_again_at_the_wake(self) -> None:
        with mock.patch.object(w, "SLEEP_AFTER_SEC", 1.5):
            self.make()
            await asyncio.sleep(0.7)
            self.assertNotIn("ask_sleep", self.api.events)
            self.clock.offset += 60
            woken = time.monotonic()
            await self.until(lambda: "ask_sleep" in self.api.events)
            self.assertGreaterEqual(time.monotonic() - woken, 1.45)

    async def test_no_warm_process_never_parks(self) -> None:
        self.make(warm=0)
        await self.until(self.server.closed.is_set)
        self.assertEqual(self.api.codes, [("finishing", "no_warm_process", None)])
        self.assertNotIn("inbound_parked", self.out.getvalue())

    async def test_a_suspend_that_never_comes_ends_in_a_reload(self) -> None:
        self.make()
        await self.until(self.server.closed.is_set)
        self.assertEqual(self.api.events.count("ask_sleep"), w.SUSPEND_TRIES)
        self.assertEqual(self.api.codes[-1], ("finishing", "suspend_failed", None))
        self.assertEqual(self.server.log, ["drain timeout=None", "aclose"])
        self.assertEqual(self.desk.exit_code, w.FAULT_EXIT)

    async def test_a_fault_is_counted_only_when_the_machine_has_not_slept(self) -> None:
        self.make()
        for code in ("no_warm_process", "park_failed", "suspend_failed", "clock_bad", "no_register"):
            self.assertEqual(self.desk.code_for(code), w.FAULT_EXIT, code)
        for code in ("job_done", "no_job", "claim_gone", "mode_changed"):
            self.assertEqual(self.desk.code_for(code), w.RESTART_EXIT, code)
        await asyncio.sleep(0.05)
        self.clock.offset += 60
        await self.until(lambda: self.desk.slept)
        self.assertEqual(self.desk.code_for("no_register"), w.RESTART_EXIT)
        self.assertEqual(self.desk.code_for("refused"), 0)

    async def test_an_unknown_or_replaced_machine_introduces_itself_again(self) -> None:
        for status in ("unknown", "stale"):
            self.make()
            self.api.status = status
            await self.until(lambda: self.api.events.count("parked") >= 3)
            self.assertNotIn("ask_sleep", self.api.events)
            self.api.status = "ok"
            await self.until(lambda: "ask_sleep" in self.api.events)
            await self.stop()

    async def test_a_small_lag_goes_on_a_large_one_never_connects(self) -> None:
        self.make()
        self.api.lag, self.api.claim = 50, CALL
        await self.until(lambda: self.server.log == ["connected"])
        self.assertIn("inbound_clock_lag s=50", self.out.getvalue())
        await self.stop()
        self.make()
        self.api.lag, self.api.claim = 3_600, CALL
        await self.until(self.server.closed.is_set)
        self.assertEqual(self.api.codes[-1][:2], ("clock_bad", "clock_bad"))
        self.assertNotIn("connected", self.server.log)

    async def test_a_clock_that_catches_up_in_time_is_good(self) -> None:
        self.make()
        self.api.lag, self.api.claim = 3_600, CALL
        await self.until(lambda: "inbound_clock_lag" in self.out.getvalue())
        self.clock.offset += 3_600
        await self.until(lambda: self.server.log == ["connected"])

    async def test_the_morning_check_answers_and_sleeps_again_without_livekit(self) -> None:
        for reachable, code in ((True, "ok"), (False, "livekit_unreachable")):
            self.make(reachable=reachable)
            self.api.claim = CHECK
            await self.until(lambda: "check_done" in self.api.events)
            self.assertIn(("check_done", code, reachable), self.api.codes)
            await self.until(lambda: "ask_sleep" in self.api.events)
            self.assertEqual(self.server.log, [])
            await self.stop()

    async def call(self) -> None:
        self.make()
        self.api.claim = CALL
        await self.until(lambda: self.server.log == ["connected"])
        self.server.handlers["worker_registered"]("id", None)
        await self.until(lambda: "registered" in self.api.events)

    async def test_one_call_then_leave_and_reload(self) -> None:
        await self.call()
        self.server.active_jobs = [object()]
        await asyncio.sleep(0.4)  # longer than every waiting time above
        self.assertEqual(self.server.log, ["connected"])
        self.server.handlers["worker_registered"]("id", None)  # a reconnect in the call
        await asyncio.sleep(0.02)
        self.assertEqual(self.api.events.count("registered"), 1)
        self.server.active_jobs = []
        await self.until(self.server.closed.is_set)
        self.assertEqual(self.api.codes[-1], ("finishing", "job_done", None))
        self.assertEqual(self.server.log, ["connected", "drain timeout=None", "aclose"])

    async def test_a_job_that_starts_while_leaving_is_waited_for(self) -> None:
        await self.call()
        self.desk.leave("no_job")
        self.server.active_jobs = [object()]
        await self.until(lambda: self.server.log[-1] == "drain timeout=None")
        await asyncio.sleep(0.1)
        self.assertNotIn("aclose", self.server.log)
        self.server.active_jobs = []
        await self.until(self.server.closed.is_set)

    async def test_leaving_ends_the_process_even_when_a_step_fails(self) -> None:
        self.make()
        self.desk.post = mock.AsyncMock(side_effect=RuntimeError("x"))
        self.desk.leave("no_job")
        await self.until(self.server.closed.is_set)

    async def test_a_close_that_never_returns_ends_the_process_and_it_restarts(self) -> None:
        await self.call()
        self.server.close_hangs = True
        self.desk.leave("no_job")
        await self.until(lambda: self.server.log[-1] == "aclose")
        self.assertEqual(self.exits, [])
        await self.until(lambda: bool(self.exits))
        self.assertEqual(self.exits, [w.RESTART_EXIT])
        self.assertIn("inbound_close_hung", self.out.getvalue())

    async def test_a_clean_close_is_not_followed_by_a_forced_end(self) -> None:
        await self.call()
        self.desk.leave("no_job")
        await self.until(self.server.closed.is_set)
        await asyncio.sleep(0.4)
        self.assertEqual(self.exits, [])

    async def test_a_failed_drain_never_cuts_a_job(self) -> None:
        await self.call()
        self.server.drain_fails = self.server.close_hangs = True
        self.server.active_jobs = [object()]
        self.desk.leave("no_job")
        await asyncio.sleep(0.5)  # longer than CLOSE_WAIT_SEC
        self.assertNotIn("aclose", self.server.log)
        self.assertEqual(self.exits, [])
        self.server.active_jobs = []
        await self.until(lambda: self.exits == [w.RESTART_EXIT])

    async def test_ten_minutes_of_refusals_leave_the_machine_stopped(self) -> None:
        self.assertEqual(ORIGINAL["REFUSED_AFTER_SEC"], 600)
        for refusal in ("nothing", "unknown"):
            with self.subTest(refusal), mock.patch.object(w, "REFUSED_AFTER_SEC", 0.3):
                self.make()
                self.api.refuse = refusal == "nothing"
                self.api.status = "ok" if refusal == "nothing" else "unknown"
                await self.until(self.server.closed.is_set)
                self.assertEqual(self.api.codes[-1][:2], ("finishing", "refused"))
                self.assertEqual(self.desk.exit_code, 0)
                self.assertEqual(self.server.log, ["drain timeout=None", "aclose"])
                await self.stop()

    async def test_one_good_answer_starts_the_ten_minutes_again(self) -> None:
        with mock.patch.object(w, "REFUSED_AFTER_SEC", 0.4):
            self.make()
            self.api.sleep = False
            for _ in range(4):
                self.api.refuse = True
                await asyncio.sleep(0.2)
                self.api.refuse = False
                await asyncio.sleep(0.1)
            self.assertIsNone(self.desk.leaving)

    async def test_a_connected_server_that_is_refused_stops_too_but_never_under_a_job(self) -> None:
        with mock.patch.object(w, "REFUSED_AFTER_SEC", 0.3):
            self.make()
            self.api.mode = "running"
            await self.until(lambda: self.server.log == ["connected"])
            self.server.handlers["worker_registered"]("id", None)
            self.server.active_jobs = [object()]
            self.api.refuse = True
            await asyncio.sleep(0.6)
            self.assertIsNone(self.desk.leaving)
            self.server.active_jobs = []
            await self.until(self.server.closed.is_set)
            self.assertEqual((self.desk.leaving, self.desk.exit_code), ("job_done", w.RESTART_EXIT))
            await self.stop()
            self.make()
            self.api.mode = "running"
            await self.until(lambda: self.server.log == ["connected"])
            self.server.handlers["worker_registered"]("id", None)
            self.api.refuse = True
            await self.until(self.server.closed.is_set)
            self.assertEqual((self.desk.leaving, self.desk.exit_code), ("refused", 0))

    async def test_the_process_ends_with_the_code_the_parent_acts_on(self) -> None:
        self.assertEqual(len({w.RESTART_EXIT, w.FAULT_EXIT, 0, 1, 2}), 5)
        for leave, sdk_ends_with, expected in (
            ("job_done", None, w.RESTART_EXIT), ("job_done", 0, w.RESTART_EXIT), ("refused", 0, 0), (None, 0, 1), (None, None, 1), (None, 3, 3),
        ):
            with self.subTest(leave=leave, sdk_ends_with=sdk_ends_with):
                self.make()
                if leave:
                    self.desk.leave(leave)

                def run_app(server: object) -> None:
                    self.assertIs(server, self.server)
                    if sdk_ends_with is not None:
                        raise SystemExit(sdk_ends_with)

                self.assertEqual(w.run(run_app, self.desk), expected)
                await self.stop()

    async def test_a_call_without_a_job_costs_eight_seconds(self) -> None:
        self.assertEqual(ORIGINAL["JOB_WAIT_SEC"], 8)

    async def test_no_job_no_registration_or_no_claim_ends_in_a_reload(self) -> None:
        await self.call()
        await self.until(self.server.closed.is_set)
        self.assertEqual(self.api.codes[-1][1], "no_job")
        await self.stop()

        self.make()
        self.api.claim = CALL
        await self.until(self.server.closed.is_set)
        self.assertEqual(self.api.codes[-1][1], "no_register")
        await self.stop()

        self.make()
        self.api.claim, self.api.registered_phase = CALL, "finishing"
        await self.until(lambda: self.server.log == ["connected"])
        self.server.handlers["worker_registered"]("id", None)
        await self.until(self.server.closed.is_set)
        self.assertEqual(self.api.codes[-1][1], "claim_gone")

    async def test_the_server_that_stays_awake_is_connected_before_the_caller(self) -> None:
        self.make()
        self.api.mode = "running"
        await self.until(lambda: self.server.log == ["connected"])
        self.server.handlers["worker_registered"]("id", None)
        await asyncio.sleep(0.4)
        self.assertNotIn("registered", self.api.events)
        self.assertEqual(self.server.log, ["connected"])
        self.api.claim = CALL
        await self.until(lambda: "registered" in self.api.events)
        self.assertEqual(self.server.log, ["connected"])

    async def test_at_the_end_of_the_day_it_reloads_to_sleep(self) -> None:
        self.make()
        self.api.mode = "running"
        await self.until(lambda: self.server.log == ["connected"])
        self.server.handlers["worker_registered"]("id", None)
        self.api.mode = "suspend"
        await self.until(self.server.closed.is_set)
        self.assertEqual(self.api.codes[-1][1], "mode_changed")

    async def test_nothing_but_codes_and_numbers_is_printed(self) -> None:
        await self.call()
        await self.until(self.server.closed.is_set)
        for line in self.out.getvalue().splitlines():
            self.assertRegex(line, r"^phone_inbound inbound_[a-z_]+( [a-z_]+=[a-z0-9_.-]+)*$")
            self.assertNotIn(CALL["call_uuid"], line)


def _connect_for_real(address: tuple[str, int], timeout: float | None = None, *_: object, **__: object) -> socket.socket:
    sock = socket.socket()
    sock.settimeout(timeout)
    _socket.socket.connect(sock, address)
    return sock


class PostTest(unittest.TestCase):
    def setUp(self) -> None:
        # test_observability.py traps every connection of the process when it is imported, and takes the trap away
        # only after its own tests, which may run in another shard. These tests talk to a server of their own.
        patcher = mock.patch.object(socket, "create_connection", _connect_for_real)
        patcher.start()
        self.addCleanup(patcher.stop)

    def serve(self, status: int, body: bytes):
        seen: list[tuple[str, dict[str, str], dict]] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                data = self.rfile.read(int(self.headers["Content-Length"]))
                seen.append((self.path, dict(self.headers), json.loads(data)))
                self.send_response(status)
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_: object) -> None:
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return seen, f"http://127.0.0.1:{server.server_port}"

    def test_the_message(self) -> None:
        seen, base = self.serve(200, b'{"ok": true, "claim": null}')
        with mock.patch.dict(os.environ, {"API_BASE": base, "WORKER_CONTEXT_SECRET": "s" * 40}):
            self.assertEqual(w.http_post({"event": "poll"}), {"ok": True, "claim": None})
        path, headers, body = seen[0]
        self.assertEqual(path, "/api/internal/phone/inbound-server")
        self.assertEqual(headers["Authorization"], "Bearer " + "s" * 40)
        self.assertEqual(headers["Connection"], "close")
        self.assertEqual(body, {"event": "poll"})

    def test_anything_else_is_none(self) -> None:
        for status, body in ((503, b'{"ok": false}'), (200, b"<html>"), (200, b"[]"), (200, b'{"ok": false}')):
            _, base = self.serve(status, body)
            with mock.patch.dict(os.environ, {"API_BASE": base}):
                self.assertIsNone(w.http_post({}))
        for base in ("", "nonsense", "http://127.0.0.1:1"):
            with mock.patch.dict(os.environ, {"API_BASE": base}):
                self.assertIsNone(w.http_post({}))


class SocketsTest(unittest.TestCase):
    def test_counts_open_connections_to_other_hosts_only(self) -> None:
        head = "  sl  local_address rem_address   st\n"
        v4 = head + "\n".join([
            "0: 0100007F:1F91 00000000:0000 0A x", "1: 0100007F:1F91 0100007F:C350 01 x",
            "2: 0A00000A:C350 08080808:01BB 01 x", "3: 0A00000A:C351 08080808:01BB 06 x"])
        v6 = head + "\n".join([
            "0: 0:1 00000000000000000000000001000000:0035 01 x",
            "1: 0:1 0000000000000000FFFF00000100007F:0035 01 x",
            "2: 0:1 B80D0120000000000000000001000000:01BB 08 x"])
        with tempfile.TemporaryDirectory() as folder:
            paths = (os.path.join(folder, "tcp"), os.path.join(folder, "tcp6"))
            for path, text in zip(paths, (v4, v6)):
                Path(path).write_text(text, encoding="ascii")
            self.assertEqual(w.open_internet_sockets(paths), 2)
            self.assertEqual(w.open_internet_sockets((folder + "/none",)), -1)


class FileTest(unittest.TestCase):
    def test_imports_only_agent_the_sdk_and_the_standard_library(self) -> None:
        source = (ROOT / "phone_inbound_worker.py").read_text(encoding="utf-8")
        names = set()
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.Import):
                names |= {alias.name.split(".")[0] for alias in node.names}
            elif isinstance(node, ast.ImportFrom):
                self.assertEqual(node.level, 0)
                names.add((node.module or "").split(".")[0])
        self.assertEqual({n for n in names if n not in sys.stdlib_module_names}, {"agent", "livekit"})
        for word in ("__import__", "importlib"):
            self.assertNotIn(word, source)

    def test_the_worker_never_signals_anything(self) -> None:
        # Only the parent does: it passes a stop on, and ends what a finished worker left behind.
        tree = ast.parse((ROOT / "phone_inbound_worker.py").read_text(encoding="utf-8"))
        used: dict[str, set[str]] = {}
        for top in tree.body:
            for node in ast.walk(top):
                word = node.id if isinstance(node, ast.Name) else node.attr if isinstance(node, ast.Attribute) else ""
                if word in ("signal", "send_signal") or "kill" in word.lower() or word in ("terminate", "raise_signal"):
                    used.setdefault(getattr(top, "name", "?"), set()).add(word)
        self.assertEqual(used, {"clear_group": {"signal", "killpg", "SIGKILL"}, "supervise": {"signal", "send_signal"}})

    def test_the_image_carries_it(self) -> None:
        copies = [line for line in (ROOT / "Dockerfile").read_text(encoding="utf-8").splitlines() if line.startswith("COPY ")]
        self.assertTrue(any(" phone_inbound_worker.py " in f"{line} " for line in copies))

    def test_ci_compiles_it(self) -> None:
        workflow = (ROOT.parents[1] / ".github" / "workflows" / "quality.yml").read_text(encoding="utf-8")
        line = next(line for line in workflow.splitlines() if "python3 -m py_compile" in line)
        self.assertIn("app/voice-livekit/phone_inbound_worker.py", line.split())


def _have_sdk() -> bool:
    try:
        from livekit.agents import AgentServer
    except Exception:  # noqa: BLE001 - missing, or a stub of another test file
        return False
    return isinstance(AgentServer, type)


@unittest.skipUnless(
    os.environ.get("INBOUND_SDK_CONTRACT_REQUIRED") == "1" or _have_sdk(), "livekit-agents is not installed (bare CI)")
class SdkContractTest(unittest.IsolatedAsyncioTestCase):
    """The real AgentServer: the parking place is where the SDK connects, and leaving ends run()."""

    async def run_server(self, api: Api, ws_url: str):
        from livekit.agents import AgentServer, JobExecutorType, WorkerOptions

        async def entry(_ctx: object) -> None:
            pass

        server = AgentServer.from_server_options(WorkerOptions(
            entrypoint_fnc=entry, job_executor_type=JobExecutorType.THREAD, num_idle_processes=1,
            ws_url=ws_url, api_key="k", api_secret="s" * 32, host="127.0.0.1", port=0,
            agent_name="phone-inbound"))
        # Thread jobs, unlike the processes of production, now and then never answer the SDK's close on a busy
        # Windows machine; the forced end then stands in for the end of run().
        self.forced = asyncio.Event()
        desk = w.Desk(server, api.post, wall=api.clock, sockets=lambda: 0, end_process=lambda _code: self.forced.set())
        return server, desk, asyncio.create_task(server.run())

    def setUp(self) -> None:
        for name, value in {**FAST, "CLOSE_WAIT_SEC": 15.0}.items():
            patch = mock.patch.object(w, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    async def asyncSetUp(self) -> None:
        # The test runner's asyncio debug mode stalls the SDK's own job threads; production does not use it.
        asyncio.get_running_loop().set_debug(False)

    async def ended(self, running: asyncio.Task, desk: w.Desk, out: io.StringIO) -> None:
        """Waits for run() to end; if it does not, says where everything stands instead of only "timeout"."""
        forced = asyncio.ensure_future(self.forced.wait())
        done, _ = await asyncio.wait([running, forced], timeout=60, return_when=asyncio.FIRST_COMPLETED)
        forced.cancel()
        if running not in done and self.forced.is_set():
            running.cancel()
            return
        if not done:
            stacks = [f"{t.get_name()}: {t.get_stack(limit=1)}" for t in asyncio.all_tasks()]
            self.fail(f"run() did not end. leaving={desk.leaving} printed={out.getvalue()!r} tasks={stacks}")
        await running

    async def test_parks_before_any_connection_and_leaves_with_a_clean_end(self) -> None:
        api = Api(Clock())
        with contextlib.redirect_stdout(io.StringIO()) as out:
            server, desk, running = await self.run_server(api, "ws://127.0.0.1:9")
            await self.ended(running, desk, out)
        self.assertEqual(desk.leaving, "suspend_failed")
        self.assertIn("inbound_parked", out.getvalue())
        self.assertNotIn("inbound_livekit_registered", out.getvalue())
        if not self.forced.is_set():
            await server.drain()
            await server.aclose()  # what the SDK's own command line does next: nothing left to do

    async def test_a_claim_registers_with_livekit_and_reports_it(self) -> None:
        from aiohttp import web
        from livekit.protocol import agent as proto

        seen: list[str] = []

        async def ws(request: web.Request) -> web.WebSocketResponse:
            sock = web.WebSocketResponse()
            await sock.prepare(request)
            first = proto.WorkerMessage()
            first.ParseFromString((await sock.receive()).data)
            seen.append(first.register.agent_name)
            reply = proto.ServerMessage()
            reply.register.worker_id = "w1"
            await sock.send_bytes(reply.SerializeToString())
            async for _ in sock:
                pass
            return sock

        app = web.Application()
        app.router.add_get("/agent", ws)
        runner = web.AppRunner(app, shutdown_timeout=0.1)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = runner.addresses[0][1]
        api = Api(Clock())
        api.claim = CALL
        with contextlib.redirect_stdout(io.StringIO()) as out:
            _, desk, running = await self.run_server(api, f"ws://127.0.0.1:{port}")
            await self.ended(running, desk, out)
        await runner.cleanup()
        self.assertEqual(seen, ["phone-inbound"])
        self.assertEqual(api.events.count("registered"), 1)
        self.assertEqual(desk.leaving, "no_job")
        self.assertIn("inbound_livekit_registered", out.getvalue())


class ParentTest(unittest.TestCase):
    """The parent: one machine, one parent, and a fresh worker after every call without an exit Fly could count."""

    def setUp(self) -> None:
        self.out = io.StringIO()
        for sig in (signal.SIGINT, signal.SIGTERM):
            self.addCleanup(signal.signal, sig, signal.getsignal(sig))

    def supervise(self, codes: list[int], *, on_clear=None, life: float = 60.0, on_wait=None) -> tuple[int, list]:
        now = [0.0]
        born: list = []

        class Child:
            def __init__(self, command, **options) -> None:
                self.command, self.options, self.signals, self.pid = command, options, [], 4_000_000 + len(born)
                born.append(self)

            def send_signal(self, sig: int) -> None:
                self.signals.append(sig)

            def wait(self) -> int:
                now[0] += life
                if on_wait:
                    on_wait(self, len(born))
                return codes[len(born) - 1]

        with contextlib.redirect_stdout(self.out), mock.patch.object(w, "clear_group", side_effect=on_clear) as self.cleared, mock.patch.object(
            w, "clear_recordings"
        ) as self.emptied:
            return w.supervise(["worker"], spawn=Child, mono=lambda: now[0]), born

    def test_every_call_gets_a_fresh_worker_and_fly_sees_no_exit(self) -> None:
        code, born = self.supervise([w.RESTART_EXIT] * 30 + [0])
        self.assertEqual((code, len(born)), (0, 31))
        self.assertTrue(all(child.options == {"start_new_session": True} for child in born))
        self.assertEqual(self.cleared.call_count, 31)
        # Before the first worker and after each one: no caller's audio waits for the next caller.
        self.assertEqual(self.emptied.call_count, 32)

    def test_a_refused_worker_leaves_the_machine_stopped(self) -> None:
        self.assertEqual(self.supervise([0])[0], 0)

    def test_faults_in_a_row_end_in_a_stopped_machine(self) -> None:
        # Exit 0, whatever the fault was: Fly's count of restarts is never reset by a start, so it is not used.
        for fault in (w.FAULT_EXIT, 1, 3, -9, -11):
            with self.subTest(fault):
                code, born = self.supervise([fault] * 50)
                self.assertEqual((code, len(born)), (0, w.FAULTS_MAX))
                self.assertIn(f"inbound_gave_up faults={w.FAULTS_MAX}", self.out.getvalue())

    def test_a_good_end_starts_the_count_again(self) -> None:
        almost = [w.FAULT_EXIT] * (w.FAULTS_MAX - 1)
        code, born = self.supervise((almost + [w.RESTART_EXIT]) * 6 + [w.FAULT_EXIT] * 50)
        self.assertEqual((code, len(born)), (0, w.FAULTS_MAX * 7))

    def test_good_ends_without_a_pause_are_faults(self) -> None:
        code, born = self.supervise([w.RESTART_EXIT] * 50, life=1.0)
        self.assertEqual((code, len(born)), (0, w.FAULTS_MAX))

    def test_a_signal_is_passed_on_once_and_nothing_is_started_after_it(self) -> None:
        # The SDK drains on the first signal and ends at once on the second: that would cut a call.
        def twice(child, n) -> None:
            if n == 2:
                signal.raise_signal(signal.SIGINT)
                signal.raise_signal(signal.SIGTERM)

        code, born = self.supervise([w.RESTART_EXIT] * 5, on_wait=twice)
        self.assertEqual((code, len(born)), (0, 2))
        self.assertEqual([child.signals for child in born], [[], [signal.SIGINT]])

    def test_a_signal_while_the_worker_is_being_started_is_not_lost(self) -> None:
        seen: list = []

        class Child:
            pid = 4_000_000

            def __init__(self, *_a, **_k) -> None:
                signal.raise_signal(signal.SIGTERM)

            def send_signal(self, sig: int) -> None:
                seen.append(sig)

            def wait(self) -> int:
                return -15

        with contextlib.redirect_stdout(self.out), mock.patch.object(w, "clear_group"), mock.patch.object(w, "clear_recordings"):
            self.assertEqual(w.supervise(["worker"], spawn=Child), 0)
        self.assertEqual(seen, [signal.SIGTERM])

    def test_a_signal_between_two_workers_starts_no_other(self) -> None:
        code, born = self.supervise([w.RESTART_EXIT] * 5, on_clear=lambda *_a, **_k: signal.raise_signal(signal.SIGINT))
        self.assertEqual((code, len(born)), (0, 1))

    def test_a_crash_leaves_the_last_upload_its_time(self) -> None:
        # A worker that crashed has not waited for its call; one that ended by itself has.
        self.supervise([-9, w.RESTART_EXIT, w.FAULT_EXIT, 0])
        self.assertEqual([call.kwargs.get("wait", 0.0) for call in self.cleared.call_args_list], [w.LEFTOVER_WAIT_SEC, 0.0, 0.0, 0.0])

    def test_no_audio_stays_on_the_machine(self) -> None:
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(tempfile, "gettempdir", return_value=folder):
            w.clear_recordings()  # nothing there yet
            audio = Path(folder) / "inworker-recordings"
            audio.mkdir()
            (audio / "a.ogg").write_bytes(b"x")
            (Path(folder) / "other").write_bytes(b"x")
            w.clear_recordings()
            self.assertEqual([p.name for p in Path(folder).iterdir()], ["other"])
        # The folder is the recorder's own.
        source = (ROOT / "recording.py").read_text(encoding="utf-8")
        self.assertIn('self._work_dir or Path(tempfile.gettempdir()) / "inworker-recordings"', source)

    def test_real_processes(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            count = os.path.join(folder, "count")
            script = os.path.join(folder, "child.py")
            with open(script, "w", encoding="utf-8") as f:
                f.write(
                    "import os, sys\n"
                    "n = os.path.getsize(sys.argv[1]) if os.path.exists(sys.argv[1]) else 0\n"
                    "open(sys.argv[1], 'a').write('x')\n"
                    f"sys.exit({w.RESTART_EXIT} if n < 3 else 0)\n"
                )
            with contextlib.redirect_stdout(self.out), mock.patch.object(w, "RELOAD_MIN_SEC", 0.0), mock.patch.object(w, "clear_recordings"):
                self.assertEqual(w.supervise([sys.executable, script, count]), 0)
            self.assertEqual(os.path.getsize(count), 4)

    @unittest.skipIf(sys.platform == "win32", "needs POSIX signals")
    def test_real_signal_drains_and_leftovers_end(self) -> None:
        child = (
            "import signal, sys, time\n"
            "def stop(*_):\n    time.sleep(1); print('drained', flush=True); sys.exit(75)\n"
            "signal.signal(signal.SIGINT, stop); print('up', flush=True); time.sleep(60)\n"
        )
        parent = f"import sys, phone_inbound_worker as w; sys.exit(w.supervise([sys.executable, '-c', {child!r}]))"
        p = subprocess.Popen([sys.executable, "-c", parent], stdout=subprocess.PIPE, text=True, cwd=os.path.dirname(w.__file__))
        self.assertEqual(p.stdout.readline(), "up\n")
        p.send_signal(signal.SIGINT)
        out, _ = p.communicate(timeout=20)
        self.assertIn("drained", out)
        self.assertEqual(p.returncode, 0)
        # What a worker leaves behind, for example a warm process after a close that hung, ends with it.
        left = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], start_new_session=True)
        w.clear_group(left.pid)
        self.assertEqual(left.wait(timeout=10), -9)
        # After a crash the group gets its time first, and no more than that.
        left = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], start_new_session=True)
        began = time.monotonic()
        w.clear_group(left.pid, wait=1.0)
        self.assertEqual(left.wait(timeout=10), -9)
        self.assertGreaterEqual(time.monotonic() - began, 1.0)
        w.clear_group(left.pid)

    def test_another_agent_name_ends_before_anything_loads(self) -> None:
        # A secret beats the file: with the outbound name this machine would be given outbound calls.
        for name in ("phone-screener", "", None, "x-phone-inbound"):
            posts: list = []
            env = {} if name is None else {"PHONE_AGENT_NAME": name}
            with self.subTest(name), mock.patch.dict(os.environ, env), contextlib.redirect_stdout(self.out), mock.patch.object(
                w, "http_post", side_effect=lambda body, **_k: posts.append(body) or {"ok": True}
            ), mock.patch.dict(sys.modules, {"agent": None}):  # an import of agent would raise
                if name is None:
                    os.environ.pop("PHONE_AGENT_NAME", None)
                with self.assertRaises(SystemExit) as end:
                    w.worker()
                self.assertEqual(end.exception.code, 0)
                self.assertEqual([(p["event"], p.get("code")) for p in posts], [("loading", None), ("finishing", "wrong_agent_name")])
                self.assertEqual(len({p["boot_id"] for p in posts}), 1)
        self.assertIn("inbound_wrong_agent_name", self.out.getvalue())
        self.assertNotIn("phone-screener", self.out.getvalue())
        # The same for a name per machine: the API sends the caller to the plain name.
        with mock.patch.dict(os.environ, {"PHONE_AGENT_NAME": "phone-inbound", "PHONE_PER_MACHINE_AGENT_NAME": " True "}), mock.patch.object(
            w, "http_post", return_value={"ok": True}
        ), contextlib.redirect_stdout(self.out), mock.patch.dict(sys.modules, {"agent": None}), self.assertRaises(SystemExit) as end:
            w.worker()
        self.assertEqual(end.exception.code, 0)
        for name in ("phone-inbound", "phone-inbound-test"):
            with self.subTest(name), mock.patch.dict(os.environ, {"PHONE_AGENT_NAME": name}), mock.patch.object(
                w, "http_post", return_value={"ok": True}
            ), mock.patch.dict(sys.modules, {"agent": None}), self.assertRaises(ImportError):
                w.worker()
        toml = (ROOT / "fly.phone-inbound.toml").read_text(encoding="utf-8")
        self.assertIn('PHONE_AGENT_NAME = "phone-inbound"', toml)

    def test_the_parent_imports_nothing_heavy_and_starts_this_file(self) -> None:
        with mock.patch.object(w, "supervise", return_value=0) as supervise, mock.patch.object(sys, "argv", ["x", "start"]):
            with self.assertRaises(SystemExit) as end:
                w.main()
        self.assertEqual(end.exception.code, 0)
        command = supervise.call_args.args[0]
        self.assertEqual(command, [sys.executable, os.path.abspath(w.__file__), "worker"])
        with mock.patch.object(w, "worker") as worker, mock.patch.object(sys, "argv", ["x", "worker"]):
            w.main()
            self.assertEqual(sys.argv[1:], ["start"])
        worker.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
