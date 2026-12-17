"""Scene notes (vision bundle, watcher half): what the candidate's camera shows, as the lab's closed,
enumerated note, made by a vision model and posted to the API, which relays it to Lexy.

Off unless ALL hold: ``R1_WATCH_SCENE_NOTES=on``, ``R1_WATCH_DEEPSEEK_API_KEY`` set, the socket's
first bind carries a ``scene`` block, the bind says ``video: true`` and a candidate is established.
Otherwise nothing here is made and the socket behaves exactly as before.

Pieces:

- ``SceneTap``: the call's pipeline thread side. When the worker wants a frame, the candidate's next
  non-probe webcam frame is turned into a 640 px RGB array ON THAT THREAD (PyAV's ``reformat`` is not
  shared with another thread), stored once, and the worker is woken. The tap also receives the face
  counts of the candidate's full samples and presence-rule samples (crops never). It never touches
  the rules, the outbox, the pool, identity, the evaluation capture or the stills ring.
- ``SceneDispatcher``: one per machine. An asyncio priority queue (``look``, then
  ``second_person``, then the rest) and 4 consumers, each running one note at a time on a shared
  ``ThreadPoolExecutor(max_workers=4, thread_name_prefix="scene")``: JPEG encode, one HTTPS call
  (hard timeout, zero retries, no redirects), validation. The per-minute cap and the 30 s back-off
  after a 429 are machine-wide. It never uses ``AnalysisPool`` or ``VlmBudget``.
- ``SceneWorker``: one per socket. Triggers (``first``, ``periodic``, ``change``, ``second_person``,
  ``look``), one note in flight with ONE pending reason (``look`` outranks the others; a pending look
  keeps up to 4 ``look_id``s), the per-socket cap, the second-person signal, the posts (``/scene/note``,
  one try, 3 s), the keep store (each note's exact JPEG for 300 s, at most 20) and the keep uploads.

The model's answer is untrusted: ``scene.forbidden_mentions`` and ``scene.validate_note`` (the lab's,
verbatim) decide; only the normalised dict ever leaves this module. Failure means no note, never a
guess. Logs are closed words only; a note's appearance values are logged ONLY when the bind's
``capture`` is true (staff trial bookings).
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import http.client
import io
import itertools
import json
import re
import socket
import threading
import time
import urllib.error
import urllib.request
from collections import Counter, deque
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Protocol

from . import scene
from .config import SceneSettings
from .media import lag_ms as frame_lag_ms

EVENT = "r1_watch_scene"
REASONS = ("first", "periodic", "change", "look", "second_person")
FAILED_WORDS = ("timeout", "refused", "bad_note", "forbidden", "no_frame", "no_face", "budget", "error")
#: dispatcher and pending order: look first, then second_person, then the rest (latest wins there)
RANK = {"look": 0, "second_person": 1}
#: the frame the model sees: the lab's 640 px, JPEG quality ladder 80/65/50, then 0.75x resizes
FRAME_SIDE = 640
JPEG_QUALITIES = (80, 65, 50)
JPEG_MIN_SIDE = 160
MAX_JPEG_BYTES = 150_000
#: the model call (the lab's request, exactly)
MAX_TOKENS = 200
MAX_ANSWER_BYTES = 256 * 1024
READ_CHUNK = 16 * 1024
DISPATCH_WORKERS = 4
#: an encode plus the call may take the call's timeout plus this before the note is a ``timeout``
ENCODE_ALLOWANCE_S = 1.0
#: a 429 holds every call of this machine for this long
BACKOFF_S = 30.0
RATE_WINDOW_S = 60.0
#: triggers and timing (seconds on the worker's monotonic clock)
TICK_S = 0.25
MIN_GAP_S = 2.0
#: after this many notes in a row with no note posted OK, at most one try per FAIL_GAP_S
FAIL_RUN = 3
FAIL_GAP_S = 60.0
RIDE_S = 1.0
MAX_LOOK_IDS = 4
FRAME_WAIT_S = 1.0
CHANGE_AFTER_S = 1.5
#: the face-count mode compared with the last note's ``faces`` (media ms)
MODE_WINDOW_MS = 2_000
#: the "published face" when no presence state was published: counts that arrived this recently
DERIVED_WINDOW_S = 2.0
#: second-person appearances (media ms)
APPEAR_WINDOW_MS = 2_000
APPEAR_RATIO = 0.8
APPEAR_COVERAGE = 0.75
APPEAR_CLOSE_MS = 3_000
MAX_APPEARANCES = 20
#: posts and the keep store
POST_TIMEOUT_S = 3.0
#: a note answered ``no_session`` is tried again after this long (the presence heartbeat)
HOLD_BEAT_S = 5.0
KEEP_S = 300.0
KEEP_MAX = 20
KEEP_QUEUE = 4
KEEP_TIMEOUT_S = 40.0
MAX_STILL_BYTES = 307_200
MAX_AGE_MS = 60_000
MAX_ID_N = 999_999
#: an API answer that stops the worker (404 any body, 401, 409 stale_epoch / erased)
STOP_OUTCOMES = frozenset({"not_found", "unauthorized", "stale_epoch", "erased"})
NOTE_ID_RE = re.compile(r"^[0-9]{1,6}-[0-9]{1,6}\Z")
LOOK_ID_RE = re.compile(r"^[a-z0-9]{1,16}\Z")
#: the scalar fields logged (with ``capture`` only) for labelling a staff run
LOG_FIELDS = (
    "main_face_visible",
    "glasses",
    "facial_hair",
    "top_colour",
    "top_type",
    "background_kind",
    "lighting",
    "other_people",
    "smiling",
    "hair",
    "overall_look",
    "confidence",
)
FACES_WORD = {"0": "f0", "1": "f1", "2": "f2", "3+": "f3plus"}


def faces_word(n: int) -> str:
    """A detector face count as the note's ``faces`` value."""
    return "3+" if n >= 3 else str(max(0, n))


# ── the model call ──────────────────────────────────────────────────────


def request_body(model: str, jpeg: bytes) -> dict[str, Any]:
    """The lab's request body, key for key (``tools/lexy_lab/models.py`` ``request_body`` with the
    DeepSeek provider's extras and ``json_mode``). No ``user``, no metadata, no identifier."""
    return {
        "model": model,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": scene.PROMPT},
                    {
                        "type": "image_url",
                        "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(jpeg).decode(), "detail": "low"},
                    },
                ],
            }
        ],
        "temperature": 0.0,
        "max_tokens": MAX_TOKENS,
        "stream": False,
        "reasoning_effort": "none",
        "thinking": {"type": "disabled"},
        "response_format": {"type": "json_object"},
    }


def list_shaped(text: str) -> str:
    """The answer with a list field's bare string wrapped in a list (``"accessories": "none"``, which the
    model gives for a single value, becomes ``["none"]``). Nothing else changes: ``scene.validate_note``
    still checks every item against its closed list, and anything that is not a JSON object is returned
    as it came."""
    try:
        obj = json.loads(text.strip())
    except (ValueError, AttributeError):
        return text
    if not isinstance(obj, dict):
        return text
    bare = [k for k in scene.LIST_FIELDS if isinstance(obj.get(k), str)]
    if not bare:
        return text
    for k in bare:
        obj[k] = [obj[k]]
    return json.dumps(obj)


def reasoning_tokens(usage: Mapping[str, Any]) -> int:
    """Reasoning tokens wherever the provider reports them (top level or the OpenAI details)."""
    details = usage.get("completion_tokens_details")
    values = [usage.get("reasoning_tokens"), details.get("reasoning_tokens") if isinstance(details, Mapping) else None]
    return max([int(v) for v in values if isinstance(v, int | float) and not isinstance(v, bool)], default=0)


@dataclass(frozen=True)
class CallAnswer:
    """``word`` None = a 200 whose text is to be judged; else ``refused`` | ``error`` | ``timeout``."""

    word: str | None
    text: str = ""
    tokens_in: int = 0
    tokens_out: int = 0
    latency_ms: int = 0
    status: int = 0


class SceneCaller(Protocol):
    model: str

    def call(self, jpeg: bytes, timeout_s: float) -> CallAnswer: ...


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:  # noqa: ANN401
        return None


class _Deadline:
    """One call's hard deadline. The connection's socket is attached as soon as it exists (before
    TLS); at the deadline a timer shuts it down, which ends any blocked connect, handshake, send or
    read at once. ``urllib``'s own timeout is per socket operation, so a model that trickles its
    answer a byte at a time would otherwise hold the call (and its thread) for minutes."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sock: Any = None
        self.fired = False

    def attach(self, sock: Any) -> Any:
        with self._lock:
            self._sock = sock
            fired = self.fired
        if fired:
            _shut(sock)
        return sock

    def fire(self) -> None:
        with self._lock:
            self.fired = True
            sock = self._sock
        if sock is not None:
            _shut(sock)


def _shut(sock: Any) -> None:
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


def _deadline_connection(base: type, deadline: _Deadline) -> type:
    class _Connection(base):  # type: ignore[misc, valid-type]
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            super().__init__(*args, **kwargs)
            create = self._create_connection
            self._create_connection = lambda *a, **k: deadline.attach(create(*a, **k))

    return _Connection


class _DeadlineHTTPHandler(urllib.request.HTTPHandler):
    def __init__(self, deadline: _Deadline) -> None:
        super().__init__()
        self._deadline = deadline

    def http_open(self, req: Any) -> Any:  # noqa: ANN401
        return self.do_open(_deadline_connection(http.client.HTTPConnection, self._deadline), req)


class _DeadlineHTTPSHandler(urllib.request.HTTPSHandler):
    def __init__(self, deadline: _Deadline) -> None:
        super().__init__()
        self._deadline = deadline

    def https_open(self, req: Any) -> Any:  # noqa: ANN401
        return self.do_open(_deadline_connection(http.client.HTTPSConnection, self._deadline), req, context=self._context)


class SceneClient:
    """Blocking urllib, run only on a dispatcher thread. Two headers (Authorization and
    Content-Type; urllib's default User-Agent is removed), no redirects, no retry, and ONE hard
    deadline of ``timeout_s`` for the whole call (connect, send and every read), with the answer
    read in chunks up to 256 KB. The key is held privately: never logged, never in an error, never
    in ``repr``. ``opener`` (tests) replaces the real transport and its deadline."""

    def __init__(
        self, base_url: str, api_key: str, model: str, *, opener: Any = None, clock: Callable[[], float] = time.perf_counter
    ) -> None:
        self._url = base_url.rstrip("/") + "/chat/completions"
        self._key = api_key
        self.model = model
        self._opener = opener
        self._clock = clock

    @staticmethod
    def _real_opener(deadline: _Deadline) -> Any:
        opener = urllib.request.build_opener(_NoRedirect, _DeadlineHTTPHandler(deadline), _DeadlineHTTPSHandler(deadline))
        opener.addheaders = []  # no User-Agent: only the two headers below are ours
        return opener

    def __repr__(self) -> str:
        return f"SceneClient(model={self.model!r})"

    def build_request(self, jpeg: bytes) -> urllib.request.Request:
        return urllib.request.Request(
            self._url,
            data=json.dumps(request_body(self.model, jpeg)).encode(),
            headers={"Authorization": f"Bearer {self._key}", "Content-Type": "application/json"},
            method="POST",
        )

    def call(self, jpeg: bytes, timeout_s: float) -> CallAnswer:
        request = self.build_request(jpeg)
        start = self._clock()

        def ms() -> int:
            return int((self._clock() - start) * 1000)

        deadline = _Deadline()
        opener = self._opener if self._opener is not None else self._real_opener(deadline)
        ends = time.monotonic() + timeout_s
        timer = threading.Timer(timeout_s, deadline.fire)
        timer.daemon = True
        timer.start()
        try:
            with opener.open(request, timeout=timeout_s) as resp:
                status = int(getattr(resp, "status", 200) or 200)
                raw = _read_until(resp, ends, deadline)
        except _TooBig:
            return CallAnswer("error", latency_ms=ms())
        except urllib.error.HTTPError as exc:
            if deadline.fired:
                return CallAnswer("timeout", latency_ms=ms())
            code = int(exc.code)
            try:
                exc.close()
            except Exception:  # noqa: BLE001 - nothing of the answer is kept
                pass
            return CallAnswer("error" if code >= 500 else "refused", latency_ms=ms(), status=code)
        except TimeoutError:
            return CallAnswer("timeout", latency_ms=ms())
        except (urllib.error.URLError, OSError) as exc:
            word = "timeout" if deadline.fired or "timed out" in str(getattr(exc, "reason", "")) else "error"
            return CallAnswer(word, latency_ms=ms())
        except Exception:  # noqa: BLE001 - any client failure is a closed word, never its text
            return CallAnswer("timeout" if deadline.fired else "error", latency_ms=ms())
        finally:
            timer.cancel()
        if raw is None or deadline.fired:
            return CallAnswer("timeout", latency_ms=ms())
        latency = ms()
        if not 200 <= status < 300:
            return CallAnswer("error" if status >= 500 else "refused", latency_ms=latency, status=status)
        try:
            data = json.loads(raw)
            text = data["choices"][0]["message"]["content"] or ""
            usage = data.get("usage") or {}
            if not isinstance(usage, Mapping):
                usage = {}
            tokens_in = int(usage.get("prompt_tokens") or 0)
            tokens_out = int(usage.get("completion_tokens") or 0)
            reasoning = reasoning_tokens(usage)
        except (ValueError, KeyError, IndexError, TypeError, AttributeError):
            return CallAnswer("error", latency_ms=latency, status=status)
        if reasoning > 0:
            return CallAnswer("refused", latency_ms=latency, status=status, tokens_in=tokens_in, tokens_out=tokens_out)
        return CallAnswer(None, text=str(text), tokens_in=tokens_in, tokens_out=tokens_out, latency_ms=latency, status=status)


class _TooBig(Exception):
    pass


def _read_until(resp: Any, ends: float, deadline: _Deadline) -> bytes | None:
    """The answer in chunks, never past ``ends`` (None) and never more than 256 KB (``_TooBig``)."""
    out = bytearray()
    while True:
        if deadline.fired or time.monotonic() >= ends:
            return None
        chunk = resp.read(min(READ_CHUNK, MAX_ANSWER_BYTES + 1 - len(out)))
        if not chunk:
            return None if deadline.fired else bytes(out)
        out += chunk
        if len(out) > MAX_ANSWER_BYTES:
            raise _TooBig


def encode_jpeg(rgb: Any) -> bytes | None:
    """``vlm.jpeg_for``'s ladder on an RGB array already made on the pipeline thread (long side at
    most 640): quality 80, 65, 50 at a target side of 640, then the side x0.75 while it is at least
    160 px (each step scaled from the source, never up); at most 150,000 bytes."""
    from PIL import Image

    source = Image.fromarray(rgb)
    side = FRAME_SIDE
    while side >= JPEG_MIN_SIDE:
        w, h = source.size
        scale = min(1.0, side / max(w, h))
        img = source if scale >= 1.0 else source.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.BILINEAR)
        for quality in JPEG_QUALITIES:
            buf = io.BytesIO()
            img.save(buf, format="JPEG", quality=quality)
            if buf.tell() <= MAX_JPEG_BYTES:
                return buf.getvalue()
        side = int(side * 0.75)
    return None


@dataclass
class NoteOutcome:
    """One note's result. ``word`` is ``ok`` or a failure word (``FAILED_WORDS``)."""

    word: str
    note: dict[str, Any] | None = None
    jpeg: bytes | None = None
    latency_ms: int = 0
    encode_ms: int = 0
    work_ms: int = 0
    tokens_in: int = 0
    tokens_out: int = 0
    status: int = 0
    #: a model call was made (latency counts)
    called: bool = False


def run_note(client: SceneCaller, rgb: Any, timeout_s: float) -> NoteOutcome:
    """On a dispatcher thread: encode, one call, judge. Never raises."""
    t0 = time.perf_counter()
    try:
        jpeg = encode_jpeg(rgb)
    except Exception:  # noqa: BLE001 - a frame that cannot be encoded is an error, nothing else
        jpeg = None
    encode_ms = int((time.perf_counter() - t0) * 1000)
    if jpeg is None:
        return NoteOutcome("error", encode_ms=encode_ms, work_ms=encode_ms)
    try:
        answer = client.call(jpeg, timeout_s)
    except Exception:  # noqa: BLE001 - see the docstring
        answer = CallAnswer("error")
    out = NoteOutcome(
        "ok",
        jpeg=jpeg,
        latency_ms=answer.latency_ms,
        encode_ms=encode_ms,
        tokens_in=answer.tokens_in,
        tokens_out=answer.tokens_out,
        status=answer.status,
        called=True,
    )
    if answer.word is not None:
        out.word = answer.word
    elif scene.forbidden_mentions(answer.text):
        out.word = "forbidden"
    else:
        note, _why = scene.validate_note(list_shaped(answer.text))
        if note is None:
            out.word = "bad_note"
        else:
            out.note = note
    out.work_ms = int((time.perf_counter() - t0) * 1000)
    return out


# ── the machine-wide dispatcher ─────────────────────────────────────────


@dataclass
class SceneJob:
    reason: str
    rgb: Any
    done: Callable[[NoteOutcome], None]
    alive: Callable[[], bool] = lambda: True


class SceneDispatcher:
    """One per machine: a priority queue, 4 consumers, a daemon thread per call (at most 8 alive), the machine's caps."""

    def __init__(
        self,
        settings: SceneSettings,
        client: SceneCaller,
        *,
        clock: Callable[[], float] = time.monotonic,
        workers: int = DISPATCH_WORKERS,
        spawn: Callable[[Awaitable[Any], str], asyncio.Task[Any]] | None = None,
    ) -> None:
        self.settings = settings
        self.client = client
        self.model = client.model
        self._clock = clock
        self._workers = workers
        self._spawn = spawn
        #: thread names ``scene_<k>`` in use; a call past its deadline keeps its slot until its
        #: thread really ends (the client's own deadline), and a fresh slot serves the next note
        self._slots: set[int] = set()
        self._slots_lock = threading.Lock()
        self._max_threads = workers * 2
        self._queue: asyncio.PriorityQueue[tuple[int, int, SceneJob]] | None = None
        self._tasks: list[asyncio.Task[Any]] = []
        self._seq = itertools.count()
        self._starts: deque[float] = deque()
        self.backoff_until: float | None = None
        self.calls = 0
        self.running = 0
        self.outcomes: Counter[str] = Counter()
        self.closed = False

    def admit(self, reserve: bool = True) -> str:
        """``ok`` (a slot of this minute is taken when ``reserve``), ``budget`` or ``backoff``."""
        now = self._clock()
        if self.backoff_until is not None and now < self.backoff_until:
            return "backoff"
        while self._starts and now - self._starts[0] >= RATE_WINDOW_S:
            self._starts.popleft()
        if len(self._starts) >= self.settings.max_per_min:
            return "budget"
        if reserve:
            self._starts.append(now)
        return "ok"

    def submit(self, job: SceneJob) -> None:
        if self.closed:
            job.done(NoteOutcome("error"))
            return
        self._ensure()
        assert self._queue is not None
        self._queue.put_nowait((RANK.get(job.reason, 2), next(self._seq), job))

    @property
    def queued(self) -> int:
        return self._queue.qsize() if self._queue is not None else 0

    def _ensure(self) -> None:
        if self._queue is not None:
            return
        self._queue = asyncio.PriorityQueue()
        for i in range(self._workers):
            coro = self._consume()
            if self._spawn is not None:
                self._tasks.append(self._spawn(coro, f"scene_consumer_{i}"))
            else:
                self._tasks.append(asyncio.get_running_loop().create_task(coro))

    async def _consume(self) -> None:
        assert self._queue is not None
        while True:
            _, _, job = await self._queue.get()
            try:
                outcome = await self._run(job)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - one note must never stop the consumer
                outcome = NoteOutcome("error")
            self.outcomes[outcome.word] += 1
            try:
                job.done(outcome)
            except Exception:  # noqa: BLE001 - a worker's failure stays with that worker
                pass

    async def _run(self, job: SceneJob) -> NoteOutcome:
        if not job.alive():
            return NoteOutcome("error")
        if self.backoff_until is not None and self._clock() < self.backoff_until:
            return NoteOutcome("refused")
        slot = self._take_slot()
        if slot is None:
            # every scene thread is still held by a call past its deadline: no call, no wait
            return NoteOutcome("budget")
        loop = asyncio.get_running_loop()
        timeout = self.settings.timeout_s
        self.calls += 1
        self.running += 1
        fut: asyncio.Future[NoteOutcome] = loop.create_future()
        try:
            threading.Thread(target=self._call_thread, args=(loop, fut, slot, job.rgb, timeout), name=f"scene_{slot}", daemon=True).start()
        except Exception:  # noqa: BLE001 - no thread, no call
            self._give_slot(slot)
            self.running -= 1
            return NoteOutcome("error")
        try:
            outcome = await asyncio.wait_for(fut, timeout + ENCODE_ALLOWANCE_S)
        except TimeoutError:
            return NoteOutcome("timeout", latency_ms=int((timeout + ENCODE_ALLOWANCE_S) * 1000), called=True)
        finally:
            self.running -= 1
        if outcome.status == 429:
            self.backoff_until = self._clock() + BACKOFF_S
        return outcome

    def _take_slot(self) -> int | None:
        with self._slots_lock:
            for k in range(self._max_threads):
                if k not in self._slots:
                    self._slots.add(k)
                    return k
        return None

    def _give_slot(self, slot: int) -> None:
        with self._slots_lock:
            self._slots.discard(slot)

    @property
    def threads_busy(self) -> int:
        with self._slots_lock:
            return len(self._slots)

    def _call_thread(self, loop: asyncio.AbstractEventLoop, fut: asyncio.Future[NoteOutcome], slot: int, rgb: Any, timeout: float) -> None:
        """A daemon thread per call (never joined at exit): encode, one call, judge."""
        try:
            out = run_note(self.client, rgb, timeout)
        except BaseException:  # noqa: BLE001 - run_note never raises; this is belt and braces
            out = NoteOutcome("error")
        finally:
            self._give_slot(slot)

        def deliver() -> None:
            if not fut.done():
                fut.set_result(out)

        try:
            loop.call_soon_threadsafe(deliver)
        except RuntimeError:  # the loop closed (shutdown): nobody waits for this note
            pass

    def close(self) -> None:
        self.closed = True
        for task in self._tasks:
            task.cancel()


# ── the pipeline thread's tap ───────────────────────────────────────────


@dataclass(frozen=True)
class SceneFrame:
    rgb: Any
    t_ms: int
    mono_s: float
    lag_ms: int


class SceneTap:
    """Shared by the call's pipeline thread (writer) and the worker on the event loop (reader).
    Everything crosses under one lock; the pipeline thread never waits on the loop."""

    def __init__(self, notify: Callable[[], None] | None = None) -> None:
        self._lock = threading.Lock()
        self._want = False
        self._frame: SceneFrame | None = None
        self._counts: deque[tuple[int, int, int]] = deque(maxlen=1024)
        self.candidate: int | None = None
        self.notify = notify
        self.frames_taken = 0
        self.frames_shed = 0

    # loop side
    def request(self) -> None:
        with self._lock:
            self._want = True
            self._frame = None

    def cancel(self) -> None:
        with self._lock:
            self._want = False
            self._frame = None

    def take(self) -> SceneFrame | None:
        with self._lock:
            frame, self._frame = self._frame, None
            return frame

    def drain(self) -> list[tuple[int, int, int]]:
        """(media t_ms, faces, sample spacing ms) since the last drain."""
        with self._lock:
            out = list(self._counts)
            self._counts.clear()
            return out

    @property
    def wanted(self) -> bool:
        return self._want

    # pipeline thread side
    def candidate_is(self, candidate_id: int | None) -> None:
        with self._lock:
            if candidate_id != self.candidate:
                self.candidate = candidate_id
                if self._frame is not None:
                    # a frame of the previous candidate the worker has not taken: never sent, and
                    # the note still wants one (of the new candidate)
                    self._frame = None
                    self._want = True
                self._counts.clear()

    def on_frame(self, pid: int, candidate_id: int | None, frame: Any, wall_ms: int, shed: bool) -> None:
        """The candidate's non-probe webcam frame, at the slot put. Converted only when wanted."""
        self.candidate_is(candidate_id)
        if candidate_id is None or pid != candidate_id or not self._want:
            return
        lag = frame_lag_ms(wall_ms, frame.t_ms)
        if lag is None:
            return
        if shed:
            self.frames_shed += 1
            return
        rgb, _ = frame.image.to_rgb(FRAME_SIDE)
        with self._lock:
            if not self._want or candidate_id != self.candidate:
                return
            self._frame = SceneFrame(rgb, int(frame.t_ms), float(frame.mono_s), int(lag))
            self._want = False
            self.frames_taken += 1
        if self.notify is not None:
            self.notify()

    def on_faces(self, pid: int, candidate_id: int | None, t_ms: int, faces: int, spacing_ms: int) -> None:
        """A face count of the candidate's full sample or presence-rule sample (crops never)."""
        self.candidate_is(candidate_id)
        if candidate_id is None or pid != candidate_id:
            return
        with self._lock:
            self._counts.append((int(t_ms), int(faces), int(spacing_ms)))


# ── second-person appearances ───────────────────────────────────────────


class Appearances:
    """Opens when at least 80% of the last 2.0 s of samples show 2+ faces with coverage of at least
    0.75 (of ``2000 / spacing`` expected samples); closes after 3.0 s below 2 faces. Ids
    ``<epoch>-<k>``, at most 20 per socket."""

    def __init__(self, epoch: int) -> None:
        self.epoch = epoch
        self._samples: deque[tuple[int, int]] = deque(maxlen=512)
        self.open: str | None = None
        self._last_multi: int | None = None
        self.opened = 0
        self.capped = 0

    def add(self, t_ms: int, faces: int, spacing_ms: int) -> str | None:
        """The new appearance's id when this sample opens one, else None."""
        self._samples.append((t_ms, faces))
        while self._samples and self._samples[0][0] <= t_ms - APPEAR_WINDOW_MS - APPEAR_CLOSE_MS:
            self._samples.popleft()
        if self.open is not None:
            if faces >= 2:
                self._last_multi = t_ms
            elif self._last_multi is None or t_ms - self._last_multi >= APPEAR_CLOSE_MS:
                self.open = None
                self._last_multi = None
            return None
        window = [n for t, n in self._samples if t > t_ms - APPEAR_WINDOW_MS]
        expected = APPEAR_WINDOW_MS / max(1, spacing_ms)
        if not window or len(window) < APPEAR_COVERAGE * expected:
            return None
        if sum(1 for n in window if n >= 2) < APPEAR_RATIO * len(window):
            return None
        self._last_multi = t_ms
        if self.opened >= MAX_APPEARANCES:
            self.capped += 1
            self.open = "capped"
            return None
        self.opened += 1
        self.open = f"{self.epoch}-{self.opened}"
        return self.open


# ── the per-socket worker ───────────────────────────────────────────────


@dataclass
class _Note:
    n: int
    reason: str
    started: float
    look_ids: list[str]
    appearance: str | None
    frame: SceneFrame | None = None


@dataclass
class _Pending:
    reason: str
    look_ids: list[str] = field(default_factory=list)
    appearance: str | None = None


@dataclass
class _Kept:
    jpeg: bytes
    note: dict[str, Any]
    reason: str
    model: str
    latency_ms: int
    usage_in: int
    usage_out: int
    at: float
    kept: bool = False


class SceneApi(Protocol):
    async def scene_note(self, body: Mapping[str, Any]) -> Any: ...
    async def scene_still_url(self, body: Mapping[str, Any]) -> Any: ...
    async def scene_still_done(self, body: Mapping[str, Any]) -> Any: ...
    async def put_object(self, url: str, headers: Mapping[str, Any], data: bytes, allowed_hosts: frozenset[str]) -> str: ...


def _rank(reason: str) -> int:
    return RANK.get(reason, 2)


class SceneWorker:
    """One socket's scene notes. All state lives on the event loop except ``tap``."""

    def __init__(
        self,
        *,
        booking_id: str,
        epoch: int,
        second_person: bool,
        settings: SceneSettings,
        dispatcher: SceneDispatcher,
        api: SceneApi,
        log: Any,
        machine: str,
        allowed_hosts: frozenset[str],
        capture: Callable[[], bool],
        presence: Callable[[], Any],
        clock: Callable[[], float] = time.monotonic,
        frame_clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.booking_id = booking_id
        self.epoch = epoch
        self.second_person = second_person
        self.settings = settings
        self.dispatcher = dispatcher
        self._api = api
        self._log = log
        self.machine = machine
        self._allowed_hosts = allowed_hosts
        self._capture = capture
        self._presence = presence
        self._clock = clock
        self._frame_clock = frame_clock
        self.tap = SceneTap(self._notify_threadsafe)
        self.appearances = Appearances(epoch)
        self._loop: asyncio.AbstractEventLoop | None = None
        self._wake: asyncio.Event | None = None
        self._tasks: list[asyncio.Task[Any]] = []
        self.stopped = False
        self.closed = False
        # notes
        self._n = 0
        self.seq = 0
        self.notes = 0
        self._flight: _Note | None = None
        self._pending: _Pending | None = None
        self._last_start: float | None = None
        self._first_done = False
        self._last_faces: str | None = None
        self._mode_at_start: str | None = None
        self._change_at: float | None = None
        self._recent: deque[tuple[int, int, float]] = deque(maxlen=512)
        self._prev_face: str | None = None
        self._prev_video: str | None = None
        # posts and keeps
        self._posts: deque[tuple[dict[str, Any], float]] = deque()
        self._held: tuple[dict[str, Any], float] | None = None
        self._held_logged = False
        self._post_wake: asyncio.Event | None = None
        self._store: dict[str, _Kept] = {}
        self._uploads: deque[str] = deque()
        self._upload_wake: asyncio.Event | None = None
        self._uploading = False
        self._uploading_id: str | None = None
        self._upload_task: asyncio.Future[str] | None = None
        self._erase_gen = 0
        #: notes completed since a note was last posted OK (the failing-run back-off)
        self._unposted_run = 0
        # counters (the socket summary)
        self.counts: Counter[str] = Counter()
        self.latencies: list[int] = []
        self.work_ms: list[int] = []
        self.errors = 0
        self._error_logged_at: float | None = None

    # ── lifecycle ───────────────────────────────────────────────────────

    def start(self, spawn: Callable[[Awaitable[Any], str], asyncio.Task[Any]] | None = None) -> None:
        self._loop = asyncio.get_running_loop()
        self._wake = asyncio.Event()
        self._post_wake = asyncio.Event()
        self._upload_wake = asyncio.Event()
        for coro, name in ((self._run(), "scene_worker"), (self._post_loop(), "scene_posts"), (self._upload_loop(), "scene_keeps")):
            self._tasks.append(spawn(coro, name) if spawn is not None else self._loop.create_task(coro))

    def close(self) -> None:
        """The socket ended: stop, cancel the tasks, forget every kept frame."""
        self.closed = True
        self._stop()
        for task in self._tasks:
            task.cancel()

    def erase(self) -> None:
        """``erase_local``: the booking's integrity data is gone: no kept frame stays, and an upload
        in flight is cancelled (and, between its steps, refused by the erase mark)."""
        self._erase_gen += 1
        self._store.clear()
        self._uploads.clear()
        task = self._upload_task
        if task is not None and not task.done():
            task.cancel()

    def vision_off(self) -> None:
        """A re-bind no longer carries ``scene`` (vision switched off for the booking): stop for
        this socket. A later bind never starts it again."""
        if self.stopped:
            return
        self._stop()
        self._log.warn(EVENT, phase="stopped", outcome="bind_off")

    def _stop(self) -> None:
        if not self.stopped:
            self.stopped = True
            self.tap.cancel()
            self._pending = None
            self._flight = None
        self._erase_gen += 1
        self._store.clear()
        self._uploads.clear()
        task = self._upload_task
        if task is not None and not task.done():
            task.cancel()
        self._posts.clear()
        self._held = None

    def _notify_threadsafe(self) -> None:
        loop, wake = self._loop, self._wake
        if loop is None or wake is None:
            return
        try:
            loop.call_soon_threadsafe(wake.set)
        except RuntimeError:  # the loop closed during shutdown
            pass

    def wake(self) -> None:
        if self._wake is not None:
            self._wake.set()

    async def _run(self) -> None:
        assert self._wake is not None
        while not self.stopped:
            self._wake.clear()
            self.step()
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=TICK_S)
            except TimeoutError:
                pass

    # ── the face as published (or, with no presence state, as counted here) ──

    def state(self, now: float) -> tuple[str, str, str]:
        """(face, video, why) of the presence publisher's latest state; when nothing was published
        (presence off for the booking, or not yet), from this worker's own counts: ``present`` when
        the counts of the last 2 s have a mode of one face or more, ``absent`` at zero, else unknown."""
        out = None
        try:
            out = self._presence()
        except Exception:  # noqa: BLE001 - reading the publisher never fails a note decision
            out = None
        st = getattr(out, "state", None)
        if st is not None:
            return str(st.face), str(st.video), str(st.why)
        recent = [n for _, n, at in self._recent if now - at <= DERIVED_WINDOW_S]
        if not recent:
            return "unknown", "unknown", "ok"
        return ("present" if _mode(recent) >= 1 else "absent"), "on", "ok"

    # ── the step (every tick, every wake) ───────────────────────────────

    def step(self) -> None:
        if self.stopped:
            return
        try:
            self._step(self._clock())
        except Exception:  # noqa: BLE001 - the worker's failure never reaches the call
            self._failed()

    def _failed(self) -> None:
        self.errors += 1
        now = self._clock()
        if self._error_logged_at is None or now - self._error_logged_at >= 60.0:
            self._error_logged_at = now
            self._log.warn(EVENT, phase="error", count=self.errors)

    def _step(self, now: float) -> None:
        counts = self.tap.drain()
        if self.tap.candidate is None:
            self._recent.clear()
            return
        for t_ms, n, spacing in counts:
            self._recent.append((t_ms, n, now))
            if n >= 1 and not self._first_done:
                self._first_done = True
                self._trigger("first")
            if self.second_person:
                opened = self.appearances.add(t_ms, n, spacing)
                if opened is not None:
                    self.counts["appearances"] += 1
                    self._trigger("second_person", appearance=opened)
        face, video, why = self.state(now)
        if self._prev_face == "absent" and face == "present":
            self._change_at = now + CHANGE_AFTER_S
        if self._prev_video == "stalled" and video == "on":
            self._trigger("change")
        self._prev_face, self._prev_video = face, video
        if self._change_at is not None and now >= self._change_at:
            self._change_at = None
            self._trigger("change")
        mode = self._count_mode()
        if mode is not None and self._last_faces is not None and mode != self._last_faces and mode != self._mode_at_start:
            self._mode_at_start = mode  # one change note per new count, never a loop on a disagreement
            self._trigger("change")
        if (
            self._last_start is not None
            and now - self._last_start >= self.settings.period_s
            and face == "present"
            and self._flight is None
            and self._pending is None
        ):
            self._trigger("periodic")
        self._advance(now, face, video, why)

    def _count_mode(self) -> str | None:
        if not self._recent:
            return None
        last = self._recent[-1][0]
        window = [n for t, n, _ in self._recent if t > last - MODE_WINDOW_MS]
        if len(window) < 2:
            return None
        return faces_word(_mode(window))

    def _trigger(self, reason: str, look_id: str | None = None, appearance: str | None = None) -> None:
        pending = self._pending
        if pending is None:
            pending = self._pending = _Pending(reason)
        elif _rank(reason) < _rank(pending.reason) or (_rank(reason) == _rank(pending.reason) and _rank(reason) == 2):
            pending.reason = reason  # look outranks the others; latest wins among the rest
        if look_id is not None and look_id not in pending.look_ids and len(pending.look_ids) < MAX_LOOK_IDS:
            pending.look_ids.append(look_id)
        if appearance is not None and pending.appearance is None:
            pending.appearance = appearance

    def _advance(self, now: float, face: str, video: str, why: str) -> None:
        cur = self._flight
        if cur is not None:
            if cur.frame is None:
                frame = self.tap.take()
                if frame is not None:
                    cur.frame = frame
                    self._submit(cur)
                elif now - cur.started >= FRAME_WAIT_S:
                    self.tap.cancel()
                    self._flight = None
                    self._finish_failed(cur, "no_frame", None)
            return
        pending = self._pending
        if pending is None or (self._last_start is not None and now - self._last_start < MIN_GAP_S):
            return
        if self._unposted_run >= FAIL_RUN and not pending.look_ids and self._last_start is not None and now - self._last_start < FAIL_GAP_S:
            return  # a failing run: at most one try a minute (a look is still served)
        self._pending = None
        blocked = "no_face" if face == "absent" else ("no_frame" if video == "stalled" or why in ("lag", "stalled") else None)
        if blocked is not None:
            self.counts["skipped_state"] += 1
            if pending.look_ids:
                self._post_failed(pending.reason, pending.look_ids[0], blocked)
            return
        if self.notes >= self.settings.max_notes:
            self._skip(pending, "budget")
            return
        admit = self.dispatcher.admit()
        if admit != "ok":
            self._skip(pending, "budget" if admit == "budget" else "refused")
            return
        n = self._next_n()
        if n is None:
            self._skip(pending, "budget")
            return
        self._last_start = now
        self._mode_at_start = self._count_mode()
        self._flight = _Note(n, pending.reason, now, list(pending.look_ids), pending.appearance)
        self.tap.request()

    def _skip(self, pending: _Pending, word: str) -> None:
        self.counts["skipped_cap" if word == "budget" else "skipped_backoff"] += 1
        if pending.look_ids:
            self._post_failed(pending.reason, pending.look_ids[0], word)

    def _next_n(self) -> int | None:
        if self._n >= MAX_ID_N:
            return None
        self._n += 1
        return self._n

    def _submit(self, cur: _Note) -> None:
        assert cur.frame is not None
        self.notes += 1
        self.counts["notes"] += 1
        self.dispatcher.submit(
            SceneJob(cur.reason, cur.frame.rgb, lambda out, cur=cur: self._completed(cur, out), alive=lambda: not self.stopped)
        )

    # ── results ─────────────────────────────────────────────────────────

    def _age_ms(self, frame: SceneFrame | None) -> int:
        if frame is None:
            return 0
        age = round((self._frame_clock() - frame.mono_s) * 1000) + frame.lag_ms
        return int(min(MAX_AGE_MS, max(0, age)))

    def _completed(self, cur: _Note, out: NoteOutcome) -> None:
        if self.stopped or cur is not self._flight:
            return
        self._flight = None
        self._unposted_run += 1  # back to 0 when a note is posted OK
        if out.called:
            self.latencies.append(int(out.latency_ms))
            self.work_ms.append(int(out.work_ms))
        self.counts["usage_in"] += int(out.tokens_in)
        self.counts["usage_out"] += int(out.tokens_out)
        if out.word == "ok" and out.note is not None and out.jpeg is not None:
            note = out.note
            self.counts["ok"] += 1
            if note.get("confidence") == "low":
                self.counts["confidence_low"] += 1
            self._last_faces = str(note.get("faces"))
            note_id = f"{self.epoch}-{cur.n}"
            self._keep_store(
                note_id,
                _Kept(out.jpeg, note, cur.reason, self.dispatcher.model, out.latency_ms, out.tokens_in, out.tokens_out, self._clock()),
            )
            body = self._body(cur.n, cur.reason, self._age_ms(cur.frame), cur.look_ids[0] if cur.look_ids else None)
            body["note"] = note
            if (
                cur.appearance is not None
                and self.second_person
                and note.get("other_people") == "yes"
                and note.get("confidence") == "high"
                and note.get("faces") in ("2", "3+")
            ):
                body["second_person"] = cur.appearance
                self.counts["asks_signalled"] += 1
            self._post(body)
        else:
            word = out.word if out.word in FAILED_WORDS else "error"
            self.counts["failed_" + word] += 1
            if cur.look_ids:
                body = self._body(cur.n, cur.reason, self._age_ms(cur.frame), cur.look_ids[0])
                body["failed"] = word
                self._post(body)
        self._log_note(cur, out)
        self.wake()

    def _finish_failed(self, cur: _Note, word: str, out: NoteOutcome | None) -> None:
        """A note that ended before a call (no frame in time)."""
        self.counts["failed_" + word] += 1
        if cur.look_ids:
            body = self._body(cur.n, cur.reason, 0, cur.look_ids[0])
            body["failed"] = word
            self._post(body)
        self._log_note(cur, out or NoteOutcome(word))

    def _post_failed(self, reason: str, look_id: str, word: str) -> None:
        """A look answered at once (state, cap or back-off): its own note id, no frame."""
        n = self._next_n()
        self.counts["failed_" + word] += 1
        if n is None:
            return
        body = self._body(n, reason, 0, look_id)
        body["failed"] = word
        self._post(body)

    def _body(self, n: int, reason: str, age_ms: int, look_id: str | None) -> dict[str, Any]:
        self.seq += 1
        body: dict[str, Any] = {
            "booking_id": self.booking_id,
            "epoch": self.epoch,
            "seq": self.seq,
            "note_id": f"{self.epoch}-{n}",
            "reason": reason,
            "age_ms": int(age_ms),
            "machine": self.machine,
        }
        if look_id is not None:
            body["look_id"] = look_id
        return body

    def _log_note(self, cur: _Note, out: NoteOutcome) -> None:
        fields: dict[str, Any] = {
            "phase": "note",
            "reason": cur.reason,
            "outcome": out.word if out.word == "ok" or out.word in FAILED_WORDS else "error",
            "epoch": self.epoch,
            "note_n": cur.n,
            "latency_ms": int(out.latency_ms),
        }
        if cur.frame is not None:
            # Recall's absolute media time in seconds (ms precision): the logger refuses numbers past 1e12
            fields["frame_t_s"] = round(cur.frame.t_ms / 1000.0, 3)
        note = out.note if out.word == "ok" else None
        capture = False
        try:
            capture = bool(self._capture())
        except Exception:  # noqa: BLE001 - unknown means no appearance values
            capture = False
        if note is not None and capture:
            fields["faces"] = FACES_WORD.get(str(note.get("faces")), "unsure")
            for key in LOG_FIELDS:
                fields[key] = note.get(key)
            for item in note.get("accessories") or ():
                fields[f"acc_{item}"] = True
        self._log.info(EVENT, **fields)

    # ── posts (in order, one try, 3 s) ──────────────────────────────────

    def _post(self, body: dict[str, Any]) -> None:
        if self.stopped:
            return
        self._posts.append((body, self._clock()))
        self._held = None  # a newer post supersedes a note held for ``no_session``
        if self._post_wake is not None:
            self._post_wake.set()

    async def _post_loop(self) -> None:
        """In order, one try each, 3 s at most. ``no_session`` (bound before the voice session
        exists) is "not yet", as presence: the latest such post is held and tried again at the next
        beat (5 s) with its ``age_ms`` grown by the wait, until a newer post supersedes it, it would
        pass 60 s of age, or it is accepted. Any other failure drops that post only."""
        wake = self._post_wake
        assert wake is not None
        while not self.stopped:
            if not self._posts:
                wake.clear()
                if self._held is None:
                    await wake.wait()
                    continue
                try:
                    await asyncio.wait_for(wake.wait(), timeout=HOLD_BEAT_S)
                    continue
                except TimeoutError:
                    held, self._held = self._held, None
                    if held is None:
                        continue
                    self._posts.append(held)
            body, built = self._posts.popleft()
            waited = int((self._clock() - built) * 1000)
            age = int(body.get("age_ms", 0)) + max(0, waited)
            if age > MAX_AGE_MS:
                self.counts["post_dropped"] += 1
                continue
            outcome = await self._api_call(self._api.scene_note({**body, "age_ms": age}), POST_TIMEOUT_S)
            if outcome == "ok":
                self.counts["posted"] += 1
                if "note" in body:
                    self._unposted_run = 0
            elif outcome == "no_session" and not self._posts:
                self._held = (body, built)
                if not self._held_logged:
                    self._held_logged = True
                    self._log.info(EVENT, phase="post", outcome=outcome)
            else:
                self.counts["post_dropped"] += 1
                if outcome != "no_session":
                    self._log.info(EVENT, phase="post", outcome=outcome)
            if outcome in STOP_OUTCOMES:
                self._stop()
                self._log.warn(EVENT, phase="stopped", outcome=outcome)

    async def _api_call(self, coro: Awaitable[Any], timeout_s: float) -> str:
        try:
            res = await asyncio.wait_for(coro, timeout=timeout_s)
            outcome = str(getattr(res, "outcome", "error"))
        except TimeoutError:
            outcome = "timeout"
        except Exception:  # noqa: BLE001 - a post never reaches the call's analysis
            outcome = "error"
        return outcome if re.fullmatch(r"[a-z][a-z0-9_]{0,31}", outcome) else "error"

    # ── inbound: look and keep (answer within the request, never wait for the model) ──

    def look(self, look_id: str) -> tuple[bool, str | None]:
        """``(True, None)`` queued (or riding the note in flight), else ``(False, why)`` with why
        ``off`` | ``no_face`` | ``capped``. A look refused for the camera state, a cap or the
        back-off also gets a post at once with ``failed`` and its ``look_id``."""
        self.counts["looks"] += 1
        queued, why, outcome = self._look(look_id)
        self._log.info(EVENT, phase="look", outcome=outcome)
        return queued, why

    def _look(self, look_id: str) -> tuple[bool, str | None, str]:
        if self.stopped:
            return False, "off", "off"
        now = self._clock()
        if self.tap.candidate is None:
            self._post_failed("look", look_id, "no_frame")
            return False, "no_face", "no_frame"
        face, video, why = self.state(now)
        if face == "absent":
            self._post_failed("look", look_id, "no_face")
            return False, "no_face", "no_face"
        if video == "stalled" or why in ("lag", "stalled"):
            self._post_failed("look", look_id, "no_frame")
            return False, "no_face", "no_frame"
        cur = self._flight
        if cur is not None and now - cur.started <= RIDE_S:
            if look_id not in cur.look_ids and len(cur.look_ids) < MAX_LOOK_IDS:
                cur.look_ids.append(look_id)
            return True, None, "ride"
        pending_look = self._pending is not None and bool(self._pending.look_ids)
        if not pending_look:
            admit = self.dispatcher.admit(reserve=False)
            if self.notes >= self.settings.max_notes or admit == "budget":
                self._post_failed("look", look_id, "budget")
                return False, "capped", "budget"
            if admit == "backoff":
                self._post_failed("look", look_id, "refused")
                return False, "capped", "refused"
        self._trigger("look", look_id=look_id)
        self.wake()
        return True, None, "queued"

    def keep(self, note_id: str) -> tuple[bool, str | None]:
        """Upload the kept frame of a note she used (once). ``gone`` past 300 s or unknown,
        ``capped`` when 4 uploads already wait behind the one in flight, ``off`` when stopped."""
        self.counts["keeps"] += 1
        queued, why = self._keep(note_id)
        self._log.info(EVENT, phase="keep", outcome="queued" if queued else str(why))
        return queued, why

    def _keep(self, note_id: str) -> tuple[bool, str | None]:
        if self.stopped:
            return False, "off"
        self._expire()
        entry = self._store.get(note_id)
        if entry is None:
            return False, "gone"
        if entry.kept:
            return True, None
        if len(self._uploads) >= KEEP_QUEUE:
            return False, "capped"
        entry.kept = True
        self._uploads.append(note_id)
        if self._upload_wake is not None:
            self._upload_wake.set()
        return True, None

    def _expire(self) -> None:
        now = self._clock()
        for key in [k for k, v in self._store.items() if now - v.at > KEEP_S and not self._held_for_upload(k)]:
            del self._store[key]

    def _held_for_upload(self, note_id: str) -> bool:
        return note_id in self._uploads or note_id == self._uploading_id

    def _keep_store(self, note_id: str, entry: _Kept) -> None:
        """At most 20, the oldest out first, but never a frame a keep already queued (``keep``
        answered ``queued`` for it). With no other room the new frame is simply not kept."""
        self._expire()
        while len(self._store) >= KEEP_MAX:
            oldest = next((k for k in self._store if not self._held_for_upload(k)), None)
            if oldest is None:
                return
            del self._store[oldest]
        self._store[note_id] = entry

    async def _upload_loop(self) -> None:
        wake = self._upload_wake
        assert wake is not None
        while not self.stopped:
            if not self._uploads:
                wake.clear()
                await wake.wait()
                continue
            note_id = self._uploads.popleft()
            entry = self._store.get(note_id)
            if entry is None:
                continue
            self._uploading = True
            self._uploading_id = note_id
            task = asyncio.ensure_future(self._upload(note_id, entry, self._erase_gen))
            self._upload_task = task
            try:
                done, _ = await asyncio.wait({task}, timeout=KEEP_TIMEOUT_S)
                if not done:
                    task.cancel()
                    outcome = "timeout"
                elif task.cancelled():
                    outcome = "erased_here"  # an erase arrived while it was in flight
                elif task.exception() is not None:
                    outcome = "error"  # an upload never reaches the call's analysis
                else:
                    outcome = task.result()
            finally:
                self._uploading = False
                self._uploading_id = None
                self._upload_task = None
            if outcome == "ok":
                self.counts["kept"] += 1
            else:
                self.counts["keep_failed"] += 1
                self._log.info(EVENT, phase="keep_upload", outcome=outcome if re.fullmatch(r"[a-z][a-z0-9_]{0,31}", outcome) else "error")
            # the frame is not needed here any more (uploaded, or never retried)
            self._store.pop(note_id, None)
            if outcome in STOP_OUTCOMES:
                self._stop()
                self._log.warn(EVENT, phase="stopped", outcome=outcome)

    async def _upload(self, note_id: str, entry: _Kept, gen: int) -> str:
        """still-url, PUT, still-done. An erase (or a stop) between any two steps ends it: no frame
        byte and no note leaves the machine after an erase is received."""
        jpeg = entry.jpeg
        if not 1 <= len(jpeg) <= MAX_STILL_BYTES:
            return "too_big"
        base = {"booking_id": self.booking_id, "epoch": self.epoch, "note_id": note_id}
        res = await self._api.scene_still_url({**base, "bytes": len(jpeg), "sha256": hashlib.sha256(jpeg).hexdigest()})
        if gen != self._erase_gen or self.stopped:
            return "erased_here"
        if not res.ok:
            return str(res.outcome)
        answer = res.body if isinstance(res.body, dict) else {}
        upload = await self._api.put_object(answer.get("put_url"), answer.get("headers") or {}, jpeg, self._allowed_hosts)
        if gen != self._erase_gen or self.stopped:
            return "erased_here"
        if upload != "ok":
            return "put_" + upload
        done = await self._api.scene_still_done(
            {
                **base,
                "reason": entry.reason,
                "note": entry.note,
                "model": entry.model,
                "latency_ms": min(60_000, max(0, int(entry.latency_ms))),
                "tokens_in": min(100_000, max(0, int(entry.usage_in))),
                "tokens_out": min(10_000, max(0, int(entry.usage_out))),
            }
        )
        return str(done.outcome)

    # ── the socket summary ──────────────────────────────────────────────

    def summary(self) -> dict[str, int]:
        c = self.counts
        out: dict[str, int] = {
            "notes": c["notes"],
            "ok": c["ok"],
            **{f"failed_{w}": c[f"failed_{w}"] for w in FAILED_WORDS},
            "looks": c["looks"],
            "keeps": c["keeps"],
            "kept": c["kept"],
            "appearances": c["appearances"],
            "asks_signalled": c["asks_signalled"],
            "skipped_cap": c["skipped_cap"],
            "skipped_backoff": c["skipped_backoff"],
            "skipped_state": c["skipped_state"],
            "confidence_low": c["confidence_low"],
            "usage_in": c["usage_in"],
            "usage_out": c["usage_out"],
            "latency_p50_ms": _pct(self.latencies, 0.5),
            "latency_p95_ms": _pct(self.latencies, 0.95),
            "work_p50_ms": _pct(self.work_ms, 0.5),
            "posted": c["posted"],
            "post_dropped": c["post_dropped"],
            "frames_shed": int(self.tap.frames_shed),
            "errors": int(self.errors),
            "stopped": int(self.stopped and not self.closed),
        }
        return {k: int(v) for k, v in out.items()}


def _mode(values: list[int]) -> int:
    """The most common value; a tie goes to the most recent of the tied values."""
    counts = Counter(values)
    best = max(counts.values())
    for v in reversed(values):
        if counts[v] == best:
            return v
    return values[-1]


def _pct(values: list[int], q: float) -> int:
    if not values:
        return 0
    ordered = sorted(values)
    return int(ordered[min(len(ordered) - 1, int(round(q * (len(ordered) - 1))))])
