"""The watcher's client for the API's internal integrity routes (contracts section 3).

Every call: bearer ``R1_INTEGRITY_SERVICE_SECRET``, a 10 s total timeout, no redirects, at most
three attempts with jittered backoff for transient failures (timeouts, connection errors, 429 and
5xx). Never retried: 400, 401, 404 and 409. Every answer is classified into one closed word:

``ok`` | ``stale_epoch`` | ``erased`` | ``no_session`` | ``no_recording`` | ``unknown_job`` |
``not_found`` | ``invalid`` | ``unauthorized`` | ``transient``

The three 409 refusals of contracts v1.4 R14: ``no_session`` (the attempt is not bound yet: hold the
item and retry after a bind that returns a ``session_id``), ``no_recording`` (still-url: drop the
still, keep the flag), ``unknown_job`` (a post-call flag of a job the API does not know: stop the job).

Write routes are idempotent on their key (``detection_id`` for flags), so a retry after a lost
answer never makes a second row. Presigned upload URLs are Secret-class: they are used once and
never logged; an upload may go only to an allowed host over https.
"""

from __future__ import annotations

import asyncio
import json
import random
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any

import aiohttp

from .config import upload_url_allowed
from .contracts import iso_ms

BASE_PATH = "/api/internal/r1/integrity/v1"
MAX_ANSWER_BYTES = 256 * 1024
OUTCOMES = (
    "ok",
    "stale_epoch",
    "erased",
    "no_session",
    "no_recording",
    "unknown_job",
    "cap_reached",
    "not_found",
    "invalid",
    "unauthorized",
    "transient",
)
#: ``cap_reached`` (PR 4): the API's still cap for the booking; the still is dropped, nothing stops
REFUSALS_409 = ("stale_epoch", "erased", "no_session", "no_recording", "unknown_job", "cap_reached")


@dataclass(frozen=True)
class ApiResponse:
    outcome: str
    status: int
    body: Any = None
    field: str | None = None

    @property
    def ok(self) -> bool:
        return self.outcome == "ok"


def classify(status: int, body: Any) -> ApiResponse:
    error = body.get("error") if isinstance(body, Mapping) else None
    if 200 <= status < 300:
        return ApiResponse("ok", status, body)
    if status == 409:
        if error in REFUSALS_409:
            return ApiResponse(str(error), status, body)
        return ApiResponse("invalid", status, body)
    if status == 404:
        return ApiResponse("not_found", status, body)
    if status in (401, 403):
        return ApiResponse("unauthorized", status, None)
    if status == 429 or status >= 500:
        return ApiResponse("transient", status, None)
    field = body.get("field") if isinstance(body, Mapping) and isinstance(body.get("field"), str) else None
    return ApiResponse("invalid", status, body, field)


class ApiClient:
    def __init__(
        self,
        base_url: str,
        secret: str,
        session: aiohttp.ClientSession,
        *,
        timeout_s: float = 10.0,
        attempts: int = 3,
        backoff_s: tuple[float, ...] = (0.5, 1.5),
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        rand: Callable[[], float] = random.random,
    ) -> None:
        self._base = base_url.rstrip("/") + BASE_PATH
        self._auth = {"Authorization": f"Bearer {secret}"}
        self._session = session
        self._timeout = aiohttp.ClientTimeout(total=timeout_s, connect=min(5.0, timeout_s))
        self._attempts = max(1, attempts)
        self._backoff = backoff_s
        self._sleep = sleep
        self._rand = rand
        self.calls = 0

    async def _once(self, method: str, path: str, body: Mapping[str, Any] | None) -> ApiResponse:
        self.calls += 1
        headers = dict(self._auth)
        if body is not None:
            headers["Content-Type"] = "application/json"
        try:
            async with self._session.request(
                method,
                self._base + path,
                headers=headers,
                data=None if body is None else json.dumps(body, separators=(",", ":")).encode(),
                timeout=self._timeout,
                allow_redirects=False,
            ) as resp:
                raw = await resp.content.read(MAX_ANSWER_BYTES + 1)
                parsed: Any = None
                if raw and len(raw) <= MAX_ANSWER_BYTES:
                    try:
                        parsed = json.loads(raw)
                    except ValueError:
                        parsed = None
                return classify(resp.status, parsed)
        except (TimeoutError, aiohttp.ClientError, OSError):
            return ApiResponse("transient", 0)

    async def call(self, method: str, path: str, body: Mapping[str, Any] | None = None, *, attempts: int | None = None) -> ApiResponse:
        tries = self._attempts if attempts is None else max(1, attempts)
        result = ApiResponse("transient", 0)
        for i in range(tries):
            result = await self._once(method, path, body)
            if result.outcome != "transient" or i == tries - 1:
                return result
            delay = self._backoff[min(i, len(self._backoff) - 1)]
            await self._sleep(delay * (0.75 + 0.5 * self._rand()))
        return result

    # ── section 3 routes ───────────────────────────────────────────────

    async def bind(self, booking_id: str, *, new_socket: bool = False, epoch: int | None = None) -> ApiResponse:
        """Contracts 3.1 with ruling R1: exactly one of ``new_socket: true`` or ``epoch``."""
        if new_socket == (epoch is not None):
            raise ValueError("bind_needs_exactly_one_of_new_socket_or_epoch")
        body: dict[str, Any] = {"booking_id": booking_id}
        if new_socket:
            body["new_socket"] = True
        else:
            body["epoch"] = epoch
        return await self.call("POST", "/bind", body)

    async def candidate_map(self, booking_id: str, epoch: int, participant_id: int, role: str, decided_by: str, at_ms: int) -> ApiResponse:
        return await self.call(
            "POST",
            "/candidate-map",
            {
                "booking_id": booking_id,
                "epoch": epoch,
                "participant_id": participant_id,
                "role": role,
                "decided_by": decided_by,
                "at": iso_ms(at_ms),
            },
        )

    async def flag(self, body: Mapping[str, Any]) -> ApiResponse:
        return await self.call("POST", "/flags", body)

    async def flag_end(self, body: Mapping[str, Any]) -> ApiResponse:
        return await self.call("POST", "/flags/end", body)

    async def after_check(self, body: Mapping[str, Any]) -> ApiResponse:
        return await self.call("POST", "/flags/after-check", body)

    async def still_url(self, body: Mapping[str, Any]) -> ApiResponse:
        return await self.call("POST", "/flags/still-url", body)

    async def still_done(self, body: Mapping[str, Any]) -> ApiResponse:
        return await self.call("POST", "/flags/still-done", body)

    async def health(self, body: Mapping[str, Any]) -> ApiResponse:
        return await self.call("POST", "/health", body)

    async def presence(self, body: Mapping[str, Any]) -> ApiResponse:
        """Slice 1 (Lexy camera truth): one try only; a failed post is dropped by the caller."""
        return await self.call("POST", "/presence", body, attempts=1)

    async def presence_still_url(self, body: Mapping[str, Any]) -> ApiResponse:
        """PR 4 (PR 3's route): presign the one still of a presence episode. One try only."""
        return await self.call("POST", "/presence/still-url", body, attempts=1)

    async def presence_still_done(self, body: Mapping[str, Any]) -> ApiResponse:
        """PR 4 (PR 3's route): the presence still is uploaded. One try only."""
        return await self.call("POST", "/presence/still-done", body, attempts=1)

    async def scene_note(self, body: Mapping[str, Any]) -> ApiResponse:
        """Vision bundle S2: one scene note (or a look's ``failed``) to relay. One try only."""
        return await self.call("POST", "/scene/note", body, attempts=1)

    async def scene_still_url(self, body: Mapping[str, Any]) -> ApiResponse:
        """Vision bundle S6: presign the kept frame of a note she used. One try only."""
        return await self.call("POST", "/scene/still-url", body, attempts=1)

    async def scene_still_done(self, body: Mapping[str, Any]) -> ApiResponse:
        """Vision bundle S6: the kept frame is uploaded; the API writes the note's row. One try only."""
        return await self.call("POST", "/scene/still-done", body, attempts=1)

    async def live(self) -> ApiResponse:
        return await self.call("GET", "/live", None)

    # ── presigned upload ───────────────────────────────────────────────

    async def put_object(self, url: str, headers: Mapping[str, Any], data: bytes, allowed_hosts: frozenset[str]) -> str:
        """Upload to a presigned URL. Returns ok | refused | transient (never the URL).

        A 4xx answer (except 408 and 429) is ``refused``; a 5xx, 408, 429 or a network error is
        ``transient``."""
        if not isinstance(url, str) or not upload_url_allowed(url, allowed_hosts):
            return "refused"
        content_type = headers.get("content-type") if isinstance(headers, Mapping) else None
        if content_type != "image/jpeg":
            return "refused"
        try:
            async with self._session.put(
                url,
                data=data,
                headers={"Content-Type": "image/jpeg"},
                timeout=aiohttp.ClientTimeout(total=30.0, connect=5.0),
                allow_redirects=False,
            ) as resp:
                await resp.content.read(4096)
                if 200 <= resp.status < 300:
                    return "ok"
                if 400 <= resp.status < 500 and resp.status not in (408, 429):
                    return "refused"  # the store refuses this object: retrying cannot help (H4)
                return "transient"
        except (TimeoutError, aiohttp.ClientError, OSError):
            return "transient"
