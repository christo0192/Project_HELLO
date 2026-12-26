"""The inbound call server's worker: it loads, falls asleep, and wakes for one call at a time (M065).

It is agent.py's phone worker with one difference, a parking place. The SDK starts as always and keeps one
job process warm, but the step that opens the LiveKit connection waits here first, until the API says a
caller holds this machine. While it waits it asks to sleep; the API then pauses the whole machine, and a
start of the machine continues this very process in under a second.

    loading -> parked -> (asleep) -> claimed -> registered with LiveKit -> one call -> leave -> loading

LEAVE AND RELOAD. A process that has connected once cannot park again, so after its call it ends and a fresh
one is started by its parent, a few lines of this file that import nothing heavy and never end between two
calls. Fly must not see these ends: it counts them, waits longer after each, gives up, and never forgets the
count until the next deploy, not even when the API starts the machine again. The worker ends
through the SDK's own drain() and aclose(), never by a signal to itself, and drain() waits for a running call
however long it takes. Only a close that hangs with no job left is ended by os._exit.

THE EXIT CODE decides what follows. RESTART_EXIT: the parent starts a fresh worker. FAULT_EXIT, or any code of
a crash: the same, but FAULTS_MAX of these in a row, with no call and no sleep between them, and the parent
ends with 0. 0: the parent ends with 0 too. A worker ends with 0 when it has had no good answer from the API
for ten minutes (nobody could put it to sleep or give it a caller), or when it would register under another name.
After exit 0 Fly (restart policy on-failure) leaves the machine stopped, so nothing stays awake for nobody. The
API's sweep finds the stopped machine, starts it a few times and then waits for the next morning.

THE CLOCKS. The monotonic clock stands still during a pause and the wall clock jumps, which is how a wake is
seen at once. Should the wall clock lag, the plain questions to the API still find the caller.

This file may import agent, the SDK and the standard library, nothing else of ours: the image's import
check starts at agent.py and cannot see what is missing here.

Every line it prints is a fixed code with numbers. Never a number, a call id, a key or an address.
"""

from __future__ import annotations

import asyncio
import http.client
import json
import os
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from collections.abc import Awaitable, Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

AGENT_NAME_START = "phone-inbound"
ASK_EVERY_SEC = 0.25
STANDBY_ASK_EVERY_SEC = 0.5
UNKNOWN_ASK_EVERY_SEC = 2.0
WAKE_TICK_SEC = 0.05
WAKE_GAP_SEC = 1.0
SLEEP_AFTER_SEC = 10.0
#: After the permission to sleep nothing is sent for this long: the machine freezes in these seconds.
QUIET_SEC = 5.0
SUSPEND_WAIT_SEC = 20.0
SUSPEND_TRIES = 3
CLOCK_LAG_MAX_SEC = 60.0
CLOCK_WAIT_SEC = 1.5
REGISTER_WAIT_SEC = 20.0
JOB_WAIT_SEC = 8.0
#: The SDK's close normally takes under a second. When it hangs, no job is left that could be cut.
CLOSE_WAIT_SEC = 30.0
#: Nothing but refusals (no answer, an error, "unknown") for this long: the machine is left stopped.
REFUSED_AFTER_SEC = 600.0
#: The worker's normal end: its parent starts a fresh one. Not used by Python or the SDK.
RESTART_EXIT = 75
#: Something was wrong and the machine has not slept since this worker started.
FAULT_EXIT = 76
FAULT_REASONS = frozenset({"no_warm_process", "park_failed", "suspend_failed", "clock_bad", "no_register"})
FAULTS_MAX = 5
#: A worker needs longer than this only to load. A normal end before it is a fault, not a call.
RELOAD_MIN_SEC = 5.0
#: After a crash: a call's own process may still be uploading its recording.
LEFTOVER_WAIT_SEC = 60.0
#: A dead connection costs this much; a slow answer may take longer, and the next question does not wait for it.
CONNECT_TIMEOUT_SEC = 0.3
ANSWER_TIMEOUT_SEC = 1.0

Answer = dict[str, Any]
Post = Callable[..., Awaitable[Answer | None]]


def say(code: str, /, **numbers: float | int | str) -> None:
    print(" ".join(["phone_inbound", code, *(f"{k}={v}" for k, v in numbers.items())]), flush=True)


# --- the API -----------------------------------------------------------------------------------------------


_tls: ssl.SSLContext | None = None


def http_post(
    body: dict[str, Any],
    *,
    connect_timeout: float = CONNECT_TIMEOUT_SEC,
    answer_timeout: float = ANSWER_TIMEOUT_SEC,
) -> Answer | None:
    """One message on a connection of its own. None for anything but a good answer; never raises."""
    global _tls
    conn: http.client.HTTPConnection | None = None
    try:
        base = urlsplit(os.environ.get("API_BASE", ""))
        secret = os.environ.get("WORKER_CONTEXT_SECRET", "")
        if base.scheme == "https":
            _tls = _tls or ssl.create_default_context()
            conn = http.client.HTTPSConnection(base.netloc, timeout=connect_timeout, context=_tls)
        else:
            conn = http.client.HTTPConnection(base.netloc, timeout=connect_timeout)
        conn.connect()
        conn.sock.settimeout(answer_timeout)
        conn.request(
            "POST",
            f"{base.path.rstrip('/')}/api/internal/phone/inbound-server",
            json.dumps(body),
            {
                "Content-Type": "application/json",
                "Authorization": f"Bearer {secret}",
                "Connection": "close",
            },
        )
        reply = conn.getresponse()
        data = reply.read(16_384)
        answer = json.loads(data) if reply.status == 200 else None
        return answer if isinstance(answer, dict) and answer.get("ok") is True else None
    except Exception:  # noqa: BLE001 - a lost message is asked again by the caller
        return None
    finally:
        if conn is not None:
            conn.close()


def make_post(machine_id: str, boot_id: str) -> Post:
    # Its own threads: a question that hangs on a dead connection must not hold up the next one.
    pool = ThreadPoolExecutor(max_workers=16, thread_name_prefix="inbound-post")

    async def post(event: str, *, code: str | None = None, ok: bool | None = None) -> Answer | None:
        body = {"machine_id": machine_id, "boot_id": boot_id, "event": event, "code": code, "ok": ok}
        return await asyncio.get_running_loop().run_in_executor(pool, http_post, body)

    return post


# --- what the machine looks like --------------------------------------------------------------------------


def open_internet_sockets(paths: tuple[str, ...] = ("/proc/net/tcp", "/proc/net/tcp6")) -> int:
    """Open connections to other hosts, of every process in the machine. -1 when it cannot be read."""
    count = 0
    seen = False
    for path in paths:
        try:
            with open(path, encoding="ascii") as table:
                rows = table.read().splitlines()[1:]
        except OSError:
            continue
        seen = True
        for row in rows:
            parts = row.split()
            remote, state = parts[2].split(":")[0], parts[3]
            loopback = remote.endswith("7F") if len(remote) == 8 else (
                remote == "00000000000000000000000001000000" or remote.endswith("FFFF00000100007F")
            )
            # 0A listens, 06 is already closed.
            if state not in ("0A", "06") and not loopback:
                count += 1
    return count if seen else -1


def livekit_reachable(timeout: float = 3.0) -> bool:
    """A TLS connection to the LiveKit host, for the morning check. Nothing is registered."""
    try:
        url = urlsplit(os.environ.get("LIVEKIT_URL", ""))
        host = url.hostname or ""
        port = url.port or (443 if url.scheme in ("wss", "https") else 80)
        with socket.create_connection((host, port), timeout) as raw:
            if url.scheme in ("wss", "https"):
                with ssl.create_default_context().wrap_socket(raw, server_hostname=host):
                    pass
        return True
    except Exception:  # noqa: BLE001
        return False


# --- the desk ---------------------------------------------------------------------------------------------


class Desk:
    """Everything between "the SDK is up" and "the process ends", for one AgentServer."""

    def __init__(
        self,
        server: Any,
        post: Post,
        *,
        wall: Callable[[], float] = time.time,
        mono: Callable[[], float] = time.monotonic,
        sockets: Callable[[], int] = open_internet_sockets,
        reachable: Callable[[], bool] = livekit_reachable,
        end_process: Callable[[int], None] = os._exit,
    ) -> None:
        self.server = server
        self.post = post
        self.wall = wall
        self.mono = mono
        self.sockets = sockets
        self.reachable = reachable
        self.end_process = end_process
        self.original = server._connection_task
        self.woken = asyncio.Event()
        self.claimed = False
        self.standby = False
        self.connected_at: float | None = None
        self.livekit_ready = False
        self.registered_at: float | None = None
        self.leaving: str | None = None
        self.exit_code = RESTART_EXIT
        self.slept = False
        self.refused_since = mono()
        self._tasks: set[asyncio.Task[Any]] = set()
        self._server_time: tuple[float, float] | None = None
        server._connection_task = self.connection_task
        server.on("worker_registered", self.on_livekit_registered)

    def _spawn(self, coro: Any) -> asyncio.Task[Any]:
        task = asyncio.get_running_loop().create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    # .. the parking place ..................................................................................

    async def connection_task(self) -> None:
        """Stands in for the SDK's _connection_task: first the parking place, then the original."""
        clock = self._spawn(self._watch_clock())
        try:
            go = await self._park()
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001
            say("inbound_park_failed", kind=type(err).__name__)
            self.leave("park_failed")
            go = False
        finally:
            clock.cancel()
        if not go:
            return
        # From here the only way out is leave().
        self.connected_at = self.mono()
        self._spawn(self._watch_call())
        await self.original()

    async def _watch_clock(self) -> None:
        wall, mono = self.wall(), self.mono()
        while True:
            await asyncio.sleep(WAKE_TICK_SEC)
            now_wall, now_mono = self.wall(), self.mono()
            gap = (now_wall - wall) - (now_mono - mono)
            wall, mono = now_wall, now_mono
            if gap > WAKE_GAP_SEC:
                say("inbound_woke", asleep_s=round(gap, 1))
                self.slept = True
                self.woken.set()

    def _warm_processes(self) -> int:
        return int(self.server._proc_pool._warmed_proc_queue.qsize())

    async def _park(self) -> bool:
        """True: connect to LiveKit now. False: this process is leaving."""
        if self._warm_processes() < 1:
            self.leave("no_warm_process")
            return False
        say("inbound_parked", sockets=self.sockets())
        event = "parked"
        idle_since = self.mono()
        granted = 0
        granted_at: float | None = None
        asking: dict[asyncio.Task[Answer | None], str] = {}
        try:
            while True:
                if self.woken.is_set():
                    self.woken.clear()
                    self._drop(asking)
                    idle_since, granted, granted_at = self.mono(), 0, None
                    self.refused_since = idle_since
                now = self.mono()
                if self._refused_too_long(now):
                    return False
                if granted_at is not None and now - granted_at < QUIET_SEC:
                    await self._wait_woken(QUIET_SEC - (now - granted_at))
                    continue
                if granted_at is None:
                    want_sleep = now - idle_since >= SLEEP_AFTER_SEC
                else:
                    want_sleep = now - granted_at >= SUSPEND_WAIT_SEC
                    if want_sleep and granted >= SUSPEND_TRIES:
                        self.leave("suspend_failed")
                        return False
                question = event if event == "parked" or not want_sleep else "ask_sleep"
                if question != "ask_sleep" or "ask_sleep" not in asking.values():
                    asking[self._spawn(self.post(question))] = question
                pause = ASK_EVERY_SEC
                for asked, answer in await self._answers(asking, pause):
                    if answer is None:
                        continue
                    if answer.get("status") != "ok":
                        # Not on the list yet, or a newer process spoke first: introduce ourselves again.
                        event = "parked"
                        pause = UNKNOWN_ASK_EVERY_SEC
                        continue
                    self.refused_since = self.mono()
                    if asked == "parked":
                        event = "poll"
                    self._note_time(answer)
                    claim = answer.get("claim")
                    if isinstance(claim, dict):
                        self._drop(asking)
                        if claim.get("kind") == "check":
                            await self._check()
                            idle_since, granted, granted_at = self.mono(), 0, None
                            break
                        if not await self._clock_good():
                            self.leave("clock_bad")
                            return False
                        self.claimed = True
                        say("inbound_claim_seen", after_ms=round((self.mono() - idle_since) * 1000))
                        return True
                    if answer.get("mode") == "running":
                        self.standby = True
                        say("inbound_standby")
                        return True
                    if asked == "ask_sleep" and answer.get("sleep") is True:
                        self._drop(asking)
                        granted, granted_at = granted + 1, self.mono()
                        say("inbound_sleep_granted", n=granted)
                        break
                if pause > ASK_EVERY_SEC:
                    await self._wait_woken(pause)
        finally:
            self._drop(asking)

    def _refused_too_long(self, now: float) -> bool:
        if now - self.refused_since < REFUSED_AFTER_SEC:
            return False
        self.leave("refused")
        return True

    def _drop(self, asking: dict[asyncio.Task[Answer | None], str]) -> None:
        for task in asking:
            task.cancel()
        asking.clear()

    async def _wait_woken(self, seconds: float) -> None:
        try:
            await asyncio.wait_for(self.woken.wait(), seconds)
        except (TimeoutError, asyncio.TimeoutError):
            pass

    async def _answers(
        self, asking: dict[asyncio.Task[Answer | None], str], seconds: float
    ) -> list[tuple[str, Answer | None]]:
        """Whatever came back within `seconds`. A wake ends the wait at once."""
        woken = asyncio.ensure_future(self.woken.wait())
        until = self.mono() + seconds
        got: list[tuple[str, Answer | None]] = []
        try:
            while not got or got[-1][1] is None or not got[-1][1].get("claim"):
                left = until - self.mono()
                if left <= 0:
                    break
                done, _ = await asyncio.wait([woken, *asking], timeout=left, return_when=asyncio.FIRST_COMPLETED)
                if woken in done:
                    break
                for task in done:
                    question = asking.pop(task)  # type: ignore[arg-type]
                    got.append((question, None if task.cancelled() or task.exception() else task.result()))  # type: ignore[arg-type]
        finally:
            woken.cancel()
        return got

    # .. the clock and the morning check ....................................................................

    def _note_time(self, answer: Answer) -> None:
        stamp = answer.get("server_time_ms")
        if isinstance(stamp, (int, float)):
            self._server_time = (stamp / 1000, self.mono())

    def _lag(self) -> float:
        if self._server_time is None:
            return 0.0
        stamp, at = self._server_time
        return stamp + (self.mono() - at) - self.wall()

    async def _clock_good(self) -> bool:
        lag = self._lag()
        if abs(lag) > 2:
            say("inbound_clock_lag", s=round(lag))
        until = self.mono() + CLOCK_WAIT_SEC
        while self._lag() > CLOCK_LAG_MAX_SEC:
            if self.mono() >= until:
                return False
            await asyncio.sleep(0.1)
        return True

    async def _check(self) -> None:
        code = "ok"
        if not await self._clock_good():
            code = "clock_bad"
        elif self._warm_processes() < 1:
            code = "no_warm_process"
        elif not await asyncio.get_running_loop().run_in_executor(None, self.reachable):
            code = "livekit_unreachable"
        say("inbound_check", result=code)
        await self._tell("check_done", code=code, ok=code == "ok")

    async def _tell(self, event: str, *, code: str | None = None, ok: bool | None = None, tries: int = 5) -> Answer | None:
        """A message that matters: sent again until the API has it, within a few seconds."""
        for _ in range(tries):
            answer = await self.post(event, code=code, ok=ok)
            if answer is not None:
                return answer
            await asyncio.sleep(0.2)
        say("inbound_post_failed", event=event)
        return None

    # .. the call ...........................................................................................

    def on_livekit_registered(self, *_: Any) -> None:
        """LiveKit has accepted this worker. Again after a reconnect in a call, which changes nothing."""
        if self.livekit_ready:
            return
        self.livekit_ready = True
        say("inbound_livekit_registered")
        if self.claimed:
            self._spawn(self._report_registered())

    async def _report_registered(self) -> None:
        if self.registered_at is not None:
            return
        self.registered_at = self.mono()
        answer = await self._tell("registered")
        if answer is None or answer.get("phase") != "registered":
            # The caller has gone, or the API never heard of us: no job will come.
            self.leave("claim_gone")

    async def _watch_call(self) -> None:
        had_job = False
        asked_at = self.mono()
        while self.leaving is None:
            await asyncio.sleep(ASK_EVERY_SEC)
            now = self.mono()
            if len(self.server.active_jobs) > 0:
                had_job = True
                continue
            if had_job:
                self.leave("job_done")
            elif self.registered_at is not None:
                if now - self.registered_at > JOB_WAIT_SEC:
                    self.leave("no_job")
            elif self.claimed or not self.livekit_ready:
                if now - (self.connected_at or now) > REGISTER_WAIT_SEC:
                    self.leave("no_register")
            elif self._refused_too_long(now):
                return
            elif now - asked_at >= STANDBY_ASK_EVERY_SEC:
                asked_at = now
                await self._ask_standby()

    async def _ask_standby(self) -> None:
        """The server that stays awake in calling hours: connected already, it waits for its caller."""
        answer = await self.post("poll")
        if answer is None:
            return
        if answer.get("status") != "ok":
            await self.post("parked")
            return
        self.refused_since = self.mono()
        claim = answer.get("claim")
        if isinstance(claim, dict):
            if claim.get("kind") == "check":
                self._note_time(answer)
                await self._check()
                return
            self.claimed = True
            await self._report_registered()
        elif answer.get("mode") != "running":
            self.leave("mode_changed")

    # .. leaving ............................................................................................

    def leave(self, code: str) -> None:
        """Ends this process, once, from a task of its own. A call that is still on is waited for."""
        if self.leaving is None:
            self.leaving = code
            self.exit_code = self.code_for(code)
            self._spawn(self._leave(code))

    def code_for(self, code: str) -> int:
        if code == "refused":
            return 0
        # A machine that slept is not awake for nobody, whatever went wrong after its wake.
        return FAULT_EXIT if code in FAULT_REASONS and not self.slept else RESTART_EXIT

    async def _leave(self, code: str) -> None:
        # Whatever fails on the way, the last step is taken: a process that stays is a server nobody can use.
        try:
            say("inbound_leaving", code=code)
            await self._tell("clock_bad" if code == "clock_bad" else "finishing", code=code)
            await self.server.drain(timeout=None)
        except Exception as err:  # noqa: BLE001
            say("inbound_leave_failed", kind=type(err).__name__)
        # drain() has waited for the job. Should it have failed, wait here: a job is on this list until its
        # process has ended, the recording upload included.
        while self.server.active_jobs:
            await asyncio.sleep(ASK_EVERY_SEC)
        # Not wait_for(): that waits for the cancelled close, which may not let itself be cancelled.
        closing = self._spawn(self.server.aclose())
        await asyncio.wait([closing], timeout=CLOSE_WAIT_SEC)
        if not closing.done() or closing.cancelled() or closing.exception() is not None:
            say("inbound_close_hung")
            self.end_process(self.exit_code)


def run(run_app: Callable[[Any], None], desk: Desk) -> int:
    """Runs the SDK to its end and gives the exit code the parent acts on."""
    code: object = None
    try:
        run_app(desk.server)
    except SystemExit as end:
        code = end.code
    if desk.leaving is None:
        # Nobody asked it to end.
        return code if isinstance(code, int) and code != 0 else 1
    return desk.exit_code


# --- the parent -------------------------------------------------------------------------------------------


def clear_group(pid: int, *, wait: float = 0.0) -> None:
    """Ends what a worker left behind in its own session. After an end of its own no call is among it: the
    worker waits for the last job process, the recording upload included. After a crash it gets `wait` seconds."""
    if not hasattr(os, "killpg"):
        return
    until = time.monotonic() + wait
    try:
        while time.monotonic() < until:
            os.killpg(pid, 0)
            time.sleep(0.2)
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def clear_recordings() -> None:
    """A call whose process was killed leaves its audio here (recording.py). Nobody uploads it any more."""
    shutil.rmtree(Path(tempfile.gettempdir()) / "inworker-recordings", ignore_errors=True)


def supervise(
    command: list[str],
    *,
    spawn: Callable[..., Any] = subprocess.Popen,
    mono: Callable[[], float] = time.monotonic,
) -> int:
    """Starts a worker, and a fresh one after each end, until told to stop or until it is no use.

    Returns 0, always: Fly leaves the machine stopped. Its restarts are for a parent that crashes."""
    child: Any = None
    asked: int | None = None
    told = False

    def tell() -> None:
        nonlocal told
        # Only the first signal: the SDK lets a call finish after one and ends at once after a second.
        if child is not None and asked is not None and not told:
            told = True
            child.send_signal(asked)

    def on_signal(sig: int, _frame: Any) -> None:
        nonlocal asked
        if asked is None:
            asked = sig
        tell()

    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, on_signal)

    clear_recordings()
    reloads = faults = 0
    while asked is None:
        born = mono()
        # A session of its own: a signal to the parent's group must not reach the worker a second time.
        child = spawn(command, start_new_session=True)
        tell()
        code, pid = child.wait(), child.pid
        child = None
        crashed = code not in (0, RESTART_EXIT, FAULT_EXIT)
        clear_group(pid, wait=LEFTOVER_WAIT_SEC if crashed else 0.0)
        clear_recordings()
        if code == 0:
            break
        good = code == RESTART_EXIT and mono() - born >= RELOAD_MIN_SEC
        faults = 0 if good else faults + 1
        if faults >= FAULTS_MAX:
            say("inbound_gave_up", faults=faults)
            break
        reloads += 1
        say("inbound_reload", n=reloads, code=code, faults=faults)
    return 0


# --- start ------------------------------------------------------------------------------------------------


def main() -> None:
    if sys.argv[1:2] == ["worker"]:
        sys.argv[1] = "start"  # what the SDK's command line knows
        worker()
    else:
        sys.exit(supervise([sys.executable, os.path.abspath(__file__), "worker"]))


def worker() -> None:
    started = time.monotonic()
    machine_id = os.environ.get("FLY_MACHINE_ID", "")
    boot_id = str(uuid.uuid4())

    def report_loading() -> None:
        body = {"machine_id": machine_id, "boot_id": boot_id, "event": "loading"}
        for _ in range(3):
            if http_post(body, connect_timeout=2.0, answer_timeout=2.0) is not None:
                return

    own_name = os.environ.get("PHONE_AGENT_NAME", "").strip().startswith(AGENT_NAME_START)
    if not own_name or os.environ.get("PHONE_PER_MACHINE_AGENT_NAME", "").strip().lower() == "true":
        # A secret beats the file. Under the outbound name LiveKit would give this machine outbound calls;
        # under a name of its own (agent.py adds the machine id) no caller would ever reach it.
        say("inbound_wrong_agent_name")
        report_loading()
        http_post(
            {"machine_id": machine_id, "boot_id": boot_id, "event": "finishing", "code": "wrong_agent_name"},
            connect_timeout=2.0,
            answer_timeout=2.0,
        )
        sys.exit(0)
    loading = threading.Thread(target=report_loading, name="inbound-loading", daemon=True)
    # Beside the slow import, so that nobody is sent to a machine that is still loading.
    loading.start()

    import agent  # noqa: PLC0415 - about nine seconds
    from livekit.agents import AgentServer, cli  # noqa: PLC0415

    loading.join(timeout=5.0)
    say("inbound_loaded", s=round(time.monotonic() - started, 1))
    server = AgentServer.from_server_options(agent.build_worker_options())
    sys.exit(run(cli.run_app, Desk(server, make_post(machine_id, boot_id))))


if __name__ == "__main__":
    main()
